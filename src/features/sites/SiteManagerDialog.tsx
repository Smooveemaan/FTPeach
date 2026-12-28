import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ChangeEvent, MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import Modal, { ModalFooterActions } from '../../components/Modal.tsx';
import ConfirmDialog from '../../components/ConfirmDialog.tsx';
import MenuItems from '../../components/MenuItems.tsx';
import type { MenuItem } from '../../components/MenuItems.tsx';
import StatusStripMessage from '../../components/StatusStripMessage.tsx';
import UnsavedChangesDialog from '../../components/UnsavedChangesDialog.tsx';
import NoticeText from '../../components/NoticeText.tsx';
import Icon from '../../components/Icon.tsx';
import { isolate } from '../../shared/bidi.ts';
import { subscribeDevError } from '../../shared/devError.ts';
import { commandResultError, errorMessage, friendlyError } from '../../shared/errorMessages.ts';
import { handler, reportRejection } from '../../shared/asyncFailure.ts';
import { portAfterProtocolChange } from '../../shared/siteContracts.ts';
import type { ManagedSite, SiteProtocol } from '../../shared/siteContracts.ts';
import type { SavedSite, SiteLayout, SiteMutationResult } from '../../platform/api/sites.ts';
import { getInterfaceScale } from '../../platform/interfaceScale.ts';
import { hostPlatform } from '../../platform/os.ts';
import { api } from '../../platform/api/index.ts';
import { useAnchoredMenu } from '../../hooks/useMenuPosition.ts';
import { useTruncated } from '../../hooks/useTruncated.ts';
import { useFitLevel } from '../../hooks/useFitLevel.ts';
import { useStatusNotice } from '../../hooks/useStatusNotice.ts';
import { SettingsTransferDialog } from '../settings/ui.ts';
import { useLogTimeFormatter } from '../settings/index.ts';
import type { SettingsTransferModel } from '../settings/index.ts';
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
import FolderInspector from './FolderInspector.tsx';
import type { FolderDraft } from './FolderInspector.tsx';
import SortModeSelect from './SortModeSelect.tsx';
import SiteTree from './SiteTree.tsx';
import { useSiteDragController } from './useSiteDragController.ts';
import { useSiteManagerDialogState } from './useSiteManagerDialogState.ts';
import type { SiteDeleteTarget } from './useSiteManagerDialogState.ts';
import { useSiteManagerMutations } from './useSiteManagerMutations.ts';
import { useSiteSecrets } from './useSiteSecrets.ts';
import { resolveEffectiveDragIds } from './siteDragModel.ts';
import { moveEntriesMenuItems } from './siteMenuItems.ts';
import {
  buildVisibleTreeRows,
  entriesForManager,
  formatBranchSummary,
  hasDuplicateSiblingFolder,
  loadCollapsedFolderIds,
  loadSortMode,
  orderedFolderOptions,
  saveCollapsedFolderIds,
  saveSortMode,
  sortManagedEntries,
} from './siteManagerModel.ts';
import type { SiteManagerKind, SiteSortMode } from './siteManagerModel.ts';

export interface SiteManagerDialogProps {
  managerKind?: SiteManagerKind;
  initialForm?: SiteForm;
  entries: ManagedSite[];
  onSave: (payload: SavedSite) => Promise<SiteMutationResult | undefined>;
  onDelete: (id: string) => Promise<SiteMutationResult | undefined>;
  onApplyLayout: (
    layout: SiteLayout,
    managerScope?: SiteManagerKind,
  ) => Promise<SiteMutationResult | undefined>;
  onSaveFolder: (payload: SavedSite) => Promise<SiteMutationResult | undefined>;
  onDeleteFolder: (id: string) => Promise<SiteMutationResult | undefined>;
  /** Export and import; what they finish with goes to the manager's own footer. */
  settingsTransfer: SettingsTransferModel;
  onConnect: (site: ManagedSite) => void;
  onVaultUnlockRequired: (retry: () => void) => void;
  onClose: () => void;
}

const NARROW_BREAKPOINT_PX = 680;

const FIELD_ERROR_ORDER: readonly SiteFormErrorField[] = [
  'name',
  'localPath',
  'webdavUrl',
  'host',
  'port',
  'maxConnections',
];

function isNarrowViewport(): boolean {
  if (typeof window === 'undefined' || window.innerWidth <= 0) return false;
  return window.innerWidth / getInterfaceScale() <= NARROW_BREAKPOINT_PX;
}

function scopeOfEntry(entry: ManagedSite): SiteManagerKind {
  return entry.kind === 'local' || entry.managerScope === 'localPaths' ? 'localPaths' : 'bookmarks';
}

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
  const isCompactSave = Boolean(initialForm);
  const siteFormId = useId();
  const folderFormId = useId();
  const addFolderButtonRef = useRef<HTMLButtonElement>(null);

  const [activeScope, setActiveScope] = useState<SiteManagerKind>(managerKind);
  useEffect(() => {
    setActiveScope(managerKind);
  }, [managerKind]);
  const isLocalPathManager = activeScope === 'localPaths';

  const [isNarrow, setIsNarrow] = useState(isNarrowViewport);
  const [narrowPane, setNarrowPane] = useState<'tree' | 'inspector'>('tree');
  useEffect(() => {
    const onResize = () => setIsNarrow(isNarrowViewport());
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const managedEntries = useMemo(
    () => entriesForManager(entries, activeScope),
    [entries, activeScope],
  );

  // Persisted collapsed folder ids across dialog sessions.
  const collapsedRef = useRef<Set<string>>(loadCollapsedFolderIds());
  const persistCollapsed = useCallback(() => {
    saveCollapsedFolderIds(collapsedRef.current);
  }, []);
  const forgetCollapsedFolder = useCallback(
    (id: string) => {
      if (collapsedRef.current.delete(id)) persistCollapsed();
    },
    [persistCollapsed],
  );

  const [expandedFolderIds, setExpandedFolderIds] = useState<Set<string>>(() => {
    const folderIds = managedEntries.filter((e) => e.kind === 'folder').map((e) => e.id);
    return new Set(folderIds.filter((id) => !collapsedRef.current.has(id)));
  });
  useEffect(() => {
    const folderIds = managedEntries.filter((e) => e.kind === 'folder').map((e) => e.id);
    setExpandedFolderIds((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (const id of folderIds) {
        if (!next.has(id) && !collapsedRef.current.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [managedEntries]);

  const expandFolder = useCallback(
    (id: string) => {
      forgetCollapsedFolder(id);
      setExpandedFolderIds((prev) => {
        if (prev.has(id)) return prev;
        const next = new Set(prev);
        next.add(id);
        return next;
      });
    },
    [forgetCollapsedFolder],
  );

  const [sortMode, setSortModeState] = useState<SiteSortMode>(() => loadSortMode(activeScope));
  useEffect(() => {
    setSortModeState(loadSortMode(activeScope));
  }, [activeScope]);
  const setSortMode = useCallback(
    (next: SiteSortMode) => {
      setSortModeState(next);
      saveSortMode(activeScope, next);
    },
    [activeScope],
  );

  const displayEntries = useMemo(
    () => sortManagedEntries(managedEntries, sortMode),
    [managedEntries, sortMode],
  );

  const dialog = useSiteManagerDialogState(initialForm);
  const {
    addingFolder,
    addingFolderParentId,
    dismissError,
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
    setAddingFolderParentId,
    setError,
    setForm,
    setNewFolderName,
    setPendingDelete,
    setRenameFolderName,
    setRenamingFolderId,
    setRenameSiteName,
    setRenamingSiteId,
    setSaving,
  } = dialog;

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    return subscribeDevError('sites', setError);
  }, [setError]);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);
  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery('');
    searchInputRef.current?.blur();
  }, []);
  const [selectedId, setSelectedId] = useState<string | null>(() =>
    isCompactSave ? '__new__' : null,
  );
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const selectionAnchorRef = useRef<string | null>(null);
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);
  const lastSelectedByScopeRef = useRef<Partial<Record<SiteManagerKind, string | null>>>({});
  const multiMoveMenu = useAnchoredMenu();
  const [editorResetSeq, setEditorResetSeq] = useState(0);
  const [autoFocusNewName, setAutoFocusNewName] = useState(isCompactSave);
  const [rsaKeySelected, setRsaKeySelected] = useState(false);
  const [pendingFolderName, setPendingFolderName] = useState('');
  const [inlineFolderDraft, setInlineFolderDraft] = useState('');
  const [fieldErrors, setFieldErrors] = useState<SiteFormErrors>({});
  const [focusFieldSignal, setFocusFieldSignal] = useState<{
    field: SiteFormErrorField;
    seq: number;
  } | null>(null);
  const [, bumpSecretSeq] = useState(0);
  const [folderDraft, setFolderDraft] = useState<FolderDraft>({ name: '', parentId: null });
  const folderBaselineRef = useRef<FolderDraft>({ name: '', parentId: null });
  const [folderFieldError, setFolderFieldError] = useState('');
  const [folderErrorFocusSeq, setFolderErrorFocusSeq] = useState(0);
  const [pendingDirtyAction, setPendingDirtyAction] = useState<(() => void) | null>(null);
  const pendingAfterDuplicateRef = useRef<(() => void) | null>(null);
  const pendingSelectIdRef = useRef<string | null>(null);

  const [notice, showNotice] = useStatusNotice();
  const folderCount = managedEntries.filter((entry) => entry.kind === 'folder').length;
  const [footerFitRef, footerFitLevel] = useFitLevel<HTMLDivElement>(1, `${notice?.id ?? ''}`);
  const [footerRef, footerTruncated] = useTruncated<HTMLDivElement>([notice?.id, footerFitLevel]);
  const [showExportOptions, setShowExportOptions] = useState(false);
  const [showImportOptions, setShowImportOptions] = useState(false);
  const moreMenu = useAnchoredMenu();

  const onDragActivateRef = useRef<(id: string) => void>(() => {});

  const {
    activeDragIds,
    activeEntry,
    activeId,
    overlayRect,
    canCollapseSource,
    containers,
    dragContentHeight,
    dropTargetFolderId,
    dropTargetRoot,
    entriesById,
    rowShifts,
    handleRowPointerDown,
    localEntries,
    moveEntryBy,
    reparentEntries,
    reparentEntry,
    registerRowNode,
    registerRootZoneNode,
    registerOverlayNode,
    setLocalEntries,
  } = useSiteDragController({
    entries: displayEntries,
    manualEntries: managedEntries,
    sortVisibleEntries:
      sortMode === 'manual' ? undefined : (list) => sortManagedEntries(list, sortMode),
    managerScope: activeScope,
    reorderEnabled: sortMode === 'manual',
    selectedIds,
    expandedFolderIds,
    onDragActivate: (id) => onDragActivateRef.current(id),
    onExpandFolder: expandFolder,
    onApplyLayout,
    onCommitSuccess: () => setError(''),
    onCommitError: (message) => setError(message || t('siteManagerDialog.saveFailed')),
  });

  const isMultiSelected = !isCompactSave && selectedIds.size > 1;
  const selectedEntry = useMemo(
    () =>
      !isMultiSelected && selectedId && selectedId !== '__new__'
        ? (entriesById.get(selectedId) ?? null)
        : null,
    [entriesById, isMultiSelected, selectedId],
  );
  const selectedIsFolder = selectedEntry?.kind === 'folder';
  const activeSiteEditingId = isCompactSave
    ? '__new__'
    : isMultiSelected
      ? null
      : selectedId === '__new__'
        ? '__new__'
        : selectedEntry && selectedEntry.kind !== 'folder'
          ? selectedEntry.id
          : null;

  // Monotonic generation for the active editor context so a deferred vault-unlock
  // retry cannot overwrite a different item or fire stale navigation callbacks.
  const editorContextRef = useRef({
    editingId: activeSiteEditingId,
    scope: activeScope,
    generation: 0,
  });
  if (
    editorContextRef.current.editingId !== activeSiteEditingId ||
    editorContextRef.current.scope !== activeScope
  ) {
    editorContextRef.current = {
      editingId: activeSiteEditingId,
      scope: activeScope,
      generation: editorContextRef.current.generation + 1,
    };
  }
  const getContextGeneration = useCallback(() => editorContextRef.current.generation, []);

  const handleVaultLocked = useCallback(() => {
    setEditorResetSeq((seq) => seq + 1);
    bumpSecretSeq((seq) => seq + 1);
  }, []);

  const {
    clearSecret,
    keyPassphraseRef,
    passwordRef,
    readSecrets,
    resetSecrets,
    revealSavedSecret,
    secretsChanged,
  } = useSiteSecrets({
    editingId: activeSiteEditingId,
    initialSecrets: initialForm,
    revealFailedMessage: t('siteManagerDialog.revealFailed'),
    setError,
    onVaultLocked: handleVaultLocked,
  });

  const syncSecretDirty = useCallback(() => {
    bumpSecretSeq((seq) => seq + 1);
  }, []);

  const editorBaselineRef = useRef<SiteForm>(
    initialForm
      ? { ...initialForm, password: '', keyPassphrase: '' }
      : selectedEntry && selectedEntry.kind !== 'folder'
        ? createSiteForm(selectedEntry)
        : createSiteForm(),
  );

  // Sync dialog form state on initial mount for master-detail mode.
  const initializedRef = useRef(false);
  useEffect(() => {
    if (initializedRef.current || isCompactSave) return;
    initializedRef.current = true;
    if (selectedEntry && selectedEntry.kind === 'folder') {
      const nextFolder = { name: selectedEntry.name, parentId: selectedEntry.parentId ?? null };
      folderBaselineRef.current = nextFolder;
      setFolderDraft(nextFolder);
    } else if (selectedEntry) {
      const next = createSiteForm(selectedEntry);
      editorBaselineRef.current = next;
      patch({ form: next });
    }
  }, [isCompactSave, patch, selectedEntry]);

  const clearPendingFolder = useCallback(() => {
    setInlineFolderDraft('');
    setPendingFolderName('');
  }, []);

  const readPendingFolderName = useCallback(() => {
    const liveDraft = inlineFolderDraft.trim();
    if (liveDraft) return liveDraft;
    return form.parentId === PENDING_FOLDER_ID ? pendingFolderName : '';
  }, [form.parentId, inlineFolderDraft, pendingFolderName]);

  const siteDirty =
    activeSiteEditingId !== null &&
    (!siteFormsEqual(form, editorBaselineRef.current) ||
      secretsChanged() ||
      Boolean(inlineFolderDraft.trim()) ||
      Boolean(pendingFolderName));

  const folderDirty =
    selectedEntry?.kind === 'folder' &&
    (folderDraft.name !== folderBaselineRef.current.name ||
      (folderDraft.parentId ?? null) !== (folderBaselineRef.current.parentId ?? null));

  const isDirty = isCompactSave ? siteDirty : selectedIsFolder ? folderDirty : siteDirty;

  // Keep inspector synchronized when backing entries update (after save/rename/reparent/delete).
  useEffect(() => {
    if (isCompactSave) return;
    if (pendingSelectIdRef.current) {
      const target = entriesById.get(pendingSelectIdRef.current);
      if (!target) return;
      const targetId = target.id;
      pendingSelectIdRef.current = null;
      setSelectedId(targetId);
      setSelectedIds(new Set([targetId]));
      selectionAnchorRef.current = targetId;
      setFocusedRowId(targetId);
      if (target.kind === 'folder') {
        const nextFolder = { name: target.name, parentId: target.parentId ?? null };
        folderBaselineRef.current = nextFolder;
        setFolderDraft(nextFolder);
        setFolderFieldError('');
      } else {
        const next = createSiteForm(target);
        editorBaselineRef.current = next;
        resetSecrets();
        setEditorResetSeq((seq) => seq + 1);
        patch({ form: next });
      }
      return;
    }
    // Prune any multi-selected ids that disappeared from backing entries.
    if (selectedIds.size > 0) {
      let stale = false;
      for (const id of selectedIds) {
        if (!entriesById.has(id)) {
          stale = true;
          break;
        }
      }
      if (stale) {
        const surviving = [...selectedIds].filter((id) => entriesById.has(id));
        if (surviving.length > 0) {
          setSelectedIds(new Set(surviving));
          if (!selectedId || !entriesById.has(selectedId)) {
            setSelectedId(surviving[0]!);
            setFocusedRowId(surviving[0]!);
          }
          return;
        }
        setSelectedIds(new Set());
        return;
      }
    }
    if (isMultiSelected) return;
    if (selectedId === '__new__' || selectedId === null) return;
    const current = entriesById.get(selectedId);
    if (!current) {
      setSelectedId(null);
      setSelectedIds((prev) => (prev.size === 0 ? prev : new Set()));
      selectionAnchorRef.current = null;
      setFocusedRowId(null);
      setNarrowPane('tree');
      return;
    }
    // Sync clean inspector when entry changed externally (inline rename, DnD reparent, import).
    if (current.kind === 'folder') {
      if (!folderDirty) {
        const nextFolder = { name: current.name, parentId: current.parentId ?? null };
        if (
          nextFolder.name !== folderBaselineRef.current.name ||
          nextFolder.parentId !== folderBaselineRef.current.parentId
        ) {
          folderBaselineRef.current = nextFolder;
          setFolderDraft(nextFolder);
        }
      }
    } else if (!siteDirty) {
      const next = createSiteForm(current);
      if (!siteFormsEqual(next, editorBaselineRef.current)) {
        editorBaselineRef.current = next;
        resetSecrets();
        setEditorResetSeq((seq) => seq + 1);
        patch({ form: next });
      }
    }
  }, [
    entriesById,
    folderDirty,
    isCompactSave,
    isMultiSelected,
    localEntries,
    patch,
    resetSecrets,
    selectedId,
    selectedIds,
    siteDirty,
  ]);

  const clearFieldError = useCallback((key: SiteFormErrorField) => {
    setFieldErrors((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);

  const handleValidationFailed = useCallback((validationErrors: SiteFormErrors) => {
    setFieldErrors(validationErrors);
    const firstInvalid = FIELD_ERROR_ORDER.find((field) => field in validationErrors);
    if (firstInvalid) {
      setFocusFieldSignal((prev) => ({ field: firstInvalid, seq: (prev?.seq ?? 0) + 1 }));
    }
  }, []);

  const selectEntryImmediate = useCallback(
    (entry: ManagedSite, openNarrowInspector = true) => {
      pendingSelectIdRef.current = null;
      setRsaKeySelected(false);
      clearPendingFolder();
      setFieldErrors({});
      setFolderFieldError('');
      resetSecrets();
      setAutoFocusNewName(false);
      setSelectedId(entry.id);
      setSelectedIds(new Set([entry.id]));
      selectionAnchorRef.current = entry.id;
      setFocusedRowId(entry.id);
      lastSelectedByScopeRef.current[scopeOfEntry(entry)] = entry.id;
      if (openNarrowInspector) setNarrowPane('inspector');
      if (entry.kind === 'folder') {
        const nextFolder = { name: entry.name, parentId: entry.parentId ?? null };
        folderBaselineRef.current = nextFolder;
        setFolderDraft(nextFolder);
        patch({
          addingFolder: false,
          addingFolderParentId: null,
          error: '',
          renamingFolderId: null,
          renamingSiteId: null,
        });
      } else {
        const nextForm = createSiteForm(entry);
        editorBaselineRef.current = nextForm;
        setEditorResetSeq((seq) => seq + 1);
        patch({
          addingFolder: false,
          addingFolderParentId: null,
          error: '',
          form: nextForm,
          renamingFolderId: null,
          renamingSiteId: null,
        });
      }
    },
    [clearPendingFolder, patch, resetSecrets],
  );

  const openNewDraftImmediate = useCallback(
    (
      parentId: string | null = null,
      kind: 'site' | 'local' = isLocalPathManager ? 'local' : 'site',
    ) => {
      pendingSelectIdRef.current = null;
      const nextForm: SiteForm = { ...createSiteForm(), kind, parentId };
      setRsaKeySelected(false);
      clearPendingFolder();
      setFieldErrors({});
      setFolderFieldError('');
      resetSecrets();
      editorBaselineRef.current = nextForm;
      setAutoFocusNewName(true);
      setSelectedId('__new__');
      setSelectedIds(new Set());
      selectionAnchorRef.current = null;
      setNarrowPane('inspector');
      setEditorResetSeq((seq) => seq + 1);
      patch({
        addingFolder: false,
        addingFolderParentId: null,
        error: '',
        form: nextForm,
        renamingFolderId: null,
        renamingSiteId: null,
      });
    },
    [clearPendingFolder, isLocalPathManager, patch, resetSecrets],
  );

  const discardCurrentChanges = useCallback(() => {
    editorContextRef.current = {
      ...editorContextRef.current,
      generation: editorContextRef.current.generation + 1,
    };
    clearPendingFolder();
    setFieldErrors({});
    setFolderFieldError('');
    resetSecrets();
    setRsaKeySelected(false);
    if (isCompactSave) {
      onClose();
      return;
    }
    if (selectedId === '__new__') {
      const rememberedId = lastSelectedByScopeRef.current[activeScope] ?? null;
      const fallback = rememberedId ? entriesById.get(rememberedId) : null;
      if (fallback) {
        selectEntryImmediate(fallback, false);
      } else {
        setSelectedId(null);
        setSelectedIds(new Set());
        selectionAnchorRef.current = null;
        setFocusedRowId(null);
        setNarrowPane('tree');
        patch({ error: '' });
      }
      return;
    }
    if (selectedEntry?.kind === 'folder') {
      const nextFolder = { name: selectedEntry.name, parentId: selectedEntry.parentId ?? null };
      folderBaselineRef.current = nextFolder;
      setFolderDraft(nextFolder);
      setError('');
    } else if (selectedEntry) {
      const resetForm = createSiteForm(selectedEntry);
      editorBaselineRef.current = resetForm;
      setEditorResetSeq((seq) => seq + 1);
      patch({ form: resetForm, error: '' });
    }
  }, [
    activeScope,
    clearPendingFolder,
    entriesById,
    isCompactSave,
    onClose,
    patch,
    resetSecrets,
    selectEntryImmediate,
    selectedEntry,
    selectedId,
    setError,
  ]);

  const guardDirty = useCallback(
    (proceed: () => void) => {
      if (saving) return;
      if (!isDirty) {
        proceed();
        return;
      }
      setPendingDirtyAction(() => proceed);
    },
    [isDirty, saving],
  );

  const toggleSelectEntry = useCallback(
    (entry: ManagedSite) => {
      guardDirty(() => {
        const base = selectedId === '__new__' ? new Set<string>() : new Set(selectedIds);
        if (base.has(entry.id)) {
          if (base.size <= 1) return;
          base.delete(entry.id);
          if (base.size === 1) {
            const remainingId = [...base][0]!;
            const remaining = entriesById.get(remainingId);
            if (remaining) {
              selectEntryImmediate(remaining, false);
              return;
            }
          }
          setSelectedIds(base);
          if (selectedId === entry.id) setSelectedId([...base].at(-1) ?? null);
          setFocusedRowId(entry.id);
          selectionAnchorRef.current = entry.id;
          return;
        }
        base.add(entry.id);
        if (base.size === 1) {
          selectEntryImmediate(entry, false);
          return;
        }
        setRsaKeySelected(false);
        clearPendingFolder();
        setFieldErrors({});
        setFolderFieldError('');
        resetSecrets();
        setSelectedIds(base);
        setSelectedId(entry.id);
        setFocusedRowId(entry.id);
        selectionAnchorRef.current = entry.id;
        patch({
          addingFolder: false,
          addingFolderParentId: null,
          renamingFolderId: null,
          renamingSiteId: null,
        });
      });
    },
    [
      clearPendingFolder,
      entriesById,
      guardDirty,
      patch,
      resetSecrets,
      selectEntryImmediate,
      selectedId,
      selectedIds,
    ],
  );

  const isSearching = searchQuery.trim().length > 0;
  const visibleTreeRows = useMemo(
    () => buildVisibleTreeRows(localEntries, expandedFolderIds, searchQuery),
    [expandedFolderIds, localEntries, searchQuery],
  );
  const visibleRowIdSet = useMemo(
    () => new Set(visibleTreeRows.map((row) => row.id)),
    [visibleTreeRows],
  );

  const extendSelectionRange = useCallback(
    (entry: ManagedSite) => {
      guardDirty(() => {
        const targetIndex = visibleTreeRows.findIndex((row) => row.id === entry.id);
        if (targetIndex < 0) {
          selectEntryImmediate(entry, false);
          return;
        }
        const anchorId = selectionAnchorRef.current ?? selectedId ?? focusedRowId;
        let anchorIndex = anchorId ? visibleTreeRows.findIndex((row) => row.id === anchorId) : -1;
        if (anchorIndex < 0) {
          anchorIndex = targetIndex;
          selectionAnchorRef.current = entry.id;
        }
        const [start, end] =
          anchorIndex <= targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
        const rangeIds = visibleTreeRows.slice(start, end + 1).map((row) => row.id);
        if (rangeIds.length <= 1) {
          selectEntryImmediate(entry, false);
          return;
        }
        setRsaKeySelected(false);
        clearPendingFolder();
        setFieldErrors({});
        setFolderFieldError('');
        resetSecrets();
        setSelectedIds(new Set(rangeIds));
        setSelectedId(entry.id);
        setFocusedRowId(entry.id);
        patch({
          addingFolder: false,
          addingFolderParentId: null,
          renamingFolderId: null,
          renamingSiteId: null,
        });
      });
    },
    [
      clearPendingFolder,
      focusedRowId,
      guardDirty,
      patch,
      resetSecrets,
      selectEntryImmediate,
      selectedId,
      visibleTreeRows,
    ],
  );

  const handleTreeSelect = useCallback(
    (entry: ManagedSite, event?: ReactMouseEvent<HTMLDivElement>) => {
      if (event) {
        const isMac = hostPlatform() === 'macos';
        if (isMac && event.ctrlKey && !event.metaKey) return;
        if (event.shiftKey) {
          extendSelectionRange(entry);
          return;
        }
        if (isMac ? event.metaKey : event.ctrlKey || event.metaKey) {
          toggleSelectEntry(entry);
          return;
        }
      }
      guardDirty(() => selectEntryImmediate(entry));
    },
    [extendSelectionRange, guardDirty, selectEntryImmediate, toggleSelectEntry],
  );

  const selectAllVisible = useCallback(() => {
    guardDirty(() => {
      if (visibleTreeRows.length === 0) return;
      if (visibleTreeRows.length === 1) {
        selectEntryImmediate(visibleTreeRows[0]!.entry, false);
        return;
      }
      setRsaKeySelected(false);
      clearPendingFolder();
      setFieldErrors({});
      setFolderFieldError('');
      resetSecrets();
      setSelectedIds(new Set(visibleTreeRows.map((row) => row.id)));
      setSelectedId(visibleTreeRows[0]!.id);
      if (!selectionAnchorRef.current) selectionAnchorRef.current = visibleTreeRows[0]!.id;
      patch({
        addingFolder: false,
        addingFolderParentId: null,
        renamingFolderId: null,
        renamingSiteId: null,
      });
    });
  }, [clearPendingFolder, guardDirty, patch, resetSecrets, selectEntryImmediate, visibleTreeRows]);

  const clearSelectionImmediate = useCallback(() => {
    pendingSelectIdRef.current = null;
    setRsaKeySelected(false);
    clearPendingFolder();
    setFieldErrors({});
    setFolderFieldError('');
    resetSecrets();
    setAutoFocusNewName(false);
    setSelectedId(null);
    setSelectedIds(new Set());
    selectionAnchorRef.current = null;
    setFocusedRowId(null);
    lastSelectedByScopeRef.current[activeScope] = null;
    setNarrowPane('tree');
    patch({
      addingFolder: false,
      addingFolderParentId: null,
      renamingFolderId: null,
      renamingSiteId: null,
    });
  }, [activeScope, clearPendingFolder, patch, resetSecrets]);

  const handleClearSelection = useCallback(() => {
    if (addingFolder || renamingFolderId || renamingSiteId) return;
    if (selectedId === null && selectedIds.size === 0) return;
    guardDirty(clearSelectionImmediate);
  }, [
    addingFolder,
    clearSelectionImmediate,
    guardDirty,
    renamingFolderId,
    renamingSiteId,
    selectedId,
    selectedIds.size,
  ]);

  const collapseMultiSelection = useCallback(() => {
    const keepId =
      (focusedRowId && entriesById.has(focusedRowId) ? focusedRowId : null) ??
      (selectedId && entriesById.has(selectedId) ? selectedId : null) ??
      [...selectedIds].find((id) => entriesById.has(id)) ??
      null;
    const entry = keepId ? entriesById.get(keepId) : null;
    if (entry) selectEntryImmediate(entry, false);
  }, [entriesById, focusedRowId, selectEntryImmediate, selectedId, selectedIds]);

  const handleSaveFolderInspector = useCallback(async (): Promise<boolean> => {
    if (!selectedEntry || selectedEntry.kind !== 'folder' || saving) return false;
    const trimmed = folderDraft.name.trim();
    if (!trimmed) {
      setFolderFieldError(t('siteManagerDialog.validation.nameRequired'));
      setFolderErrorFocusSeq((seq) => seq + 1);
      return false;
    }
    if (
      hasDuplicateSiblingFolder(managedEntries, trimmed, folderDraft.parentId, selectedEntry.id)
    ) {
      setFolderFieldError(t('siteManagerDialog.validation.duplicateFolderName'));
      setFolderErrorFocusSeq((seq) => seq + 1);
      return false;
    }
    setFolderFieldError('');
    setSaving(true);
    setError('');
    try {
      const result = await onSaveFolder({
        id: selectedEntry.id,
        name: trimmed,
        parentId: folderDraft.parentId,
        managerScope: isLocalPathManager ? 'localPaths' : 'bookmarks',
      });
      if (result?.ok === false) {
        setError(friendlyError(commandResultError(result)) || t('siteManagerDialog.saveFailed'));
        return false;
      }
      setLocalEntries((current) =>
        current.map((entry) =>
          entry.id === selectedEntry.id
            ? { ...entry, name: trimmed, parentId: folderDraft.parentId }
            : entry,
        ),
      );
      const nextFolder = { name: trimmed, parentId: folderDraft.parentId };
      folderBaselineRef.current = nextFolder;
      setFolderDraft(nextFolder);
      return true;
    } catch (cause) {
      setError(errorMessage(cause) || t('siteManagerDialog.saveFailed'));
      return false;
    } finally {
      setSaving(false);
    }
  }, [
    folderDraft,
    isLocalPathManager,
    managedEntries,
    onSaveFolder,
    saving,
    selectedEntry,
    setError,
    setLocalEntries,
    setSaving,
    t,
  ]);

  const handleSiteSaved = useCallback(
    (
      savedId: string | undefined,
      resolvedParentId: string | null,
      submittedSecrets: { hasPassword: boolean; hasKeyPassphrase: boolean },
    ) => {
      if (isCompactSave) {
        onClose();
        return;
      }
      const nextBaseline: SiteForm = {
        ...form,
        parentId: resolvedParentId,
        password: '',
        keyPassphrase: '',
        hasPassword: form.removePassword ? false : form.hasPassword || submittedSecrets.hasPassword,
        removePassword: false,
        hasKeyPassphrase: form.removeKeyPassphrase
          ? false
          : form.hasKeyPassphrase || submittedSecrets.hasKeyPassphrase,
        removeKeyPassphrase: false,
      };
      editorBaselineRef.current = nextBaseline;
      resetSecrets();
      setEditorResetSeq((seq) => seq + 1);
      if (selectedId === '__new__') {
        if (savedId) {
          pendingSelectIdRef.current = savedId;
          setSelectedId(savedId);
          setSelectedIds(new Set([savedId]));
          selectionAnchorRef.current = savedId;
          setFocusedRowId(savedId);
          patch({ form: nextBaseline });
        } else {
          setSelectedId(null);
          setSelectedIds(new Set());
          selectionAnchorRef.current = null;
          setFocusedRowId(null);
        }
      } else {
        patch({ form: nextBaseline });
      }
    },
    [form, isCompactSave, onClose, patch, resetSecrets, selectedId],
  );

  const handleEntryDeleted = useCallback(
    (target: SiteDeleteTarget) => {
      setSelectedIds((prev) => {
        if (!prev.has(target.id)) return prev;
        const next = new Set(prev);
        next.delete(target.id);
        return next;
      });
      if (selectedId !== target.id) {
        if (target.kind === 'folder') {
          const grandparentId = entriesById.get(target.id)?.parentId ?? null;
          if (editorBaselineRef.current.parentId === target.id) {
            editorBaselineRef.current = { ...editorBaselineRef.current, parentId: grandparentId };
          }
          if (folderBaselineRef.current.parentId === target.id) {
            folderBaselineRef.current = { ...folderBaselineRef.current, parentId: grandparentId };
          }
          setForm((current) =>
            current.parentId === target.id ? { ...current, parentId: grandparentId } : current,
          );
          setFolderDraft((current) =>
            current.parentId === target.id ? { ...current, parentId: grandparentId } : current,
          );
        }
        return;
      }
      if (selectedIds.size > 1) return;
      const index = visibleTreeRows.findIndex((row) => row.id === target.id);
      const neighbor = visibleTreeRows[index + 1] ?? visibleTreeRows[index - 1] ?? null;
      if (neighbor) {
        selectEntryImmediate(neighbor.entry, false);
      } else {
        setSelectedId(null);
        setSelectedIds(new Set());
        selectionAnchorRef.current = null;
        setFocusedRowId(null);
        setNarrowPane('tree');
      }
    },
    [entriesById, selectEntryImmediate, selectedId, selectedIds.size, setForm, visibleTreeRows],
  );

  const handleFolderCreated = useCallback((folderId: string | undefined) => {
    if (!folderId) return;
    pendingSelectIdRef.current = folderId;
    setFocusedRowId(folderId);
  }, []);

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
    editingId: activeSiteEditingId,
    entries: managedEntries,
    isLocalPathManager,
    readPendingFolderName,
    clearPendingFolder,
    onValidationFailed: handleValidationFailed,
    readSecrets,
    saveFailedMessage: t('siteManagerDialog.saveFailed'),
    duplicateFolderMessage: t('siteManagerDialog.validation.duplicateFolderName'),
    getContextGeneration,
    onSave,
    onDelete,
    onSaveFolder,
    onDeleteFolder,
    onVaultUnlockRequired,
    setLocalEntries,
    onFolderDeleted: forgetCollapsedFolder,
    onSiteSaved: handleSiteSaved,
    onFolderCreated: handleFolderCreated,
    onEntryDeleted: handleEntryDeleted,
  });

  const duplicateSite = async (site: ManagedSite) => {
    if (saving) return;
    setSaving(true);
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
        if (result.id) pendingSelectIdRef.current = result.id;
      } else if (result?.errorCode !== 'cancelled') {
        setError(
          friendlyError(commandResultError(result ?? {})) || t('siteManagerDialog.saveFailed'),
        );
      }
    } catch (cause) {
      setError(errorMessage(cause) || t('siteManagerDialog.saveFailed'));
    } finally {
      setSaving(false);
    }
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

  const toggleFolder = (id: string) => {
    setExpandedFolderIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
        collapsedRef.current.add(id);
      } else {
        next.add(id);
        collapsedRef.current.delete(id);
      }
      persistCollapsed();
      return next;
    });
  };

  const expandAllFolders = () => {
    const folderIds = managedEntries.filter((e) => e.kind === 'folder').map((e) => e.id);
    for (const id of folderIds) collapsedRef.current.delete(id);
    persistCollapsed();
    setExpandedFolderIds(new Set(folderIds));
  };

  const collapseAllFolders = () => {
    const folderIds = managedEntries.filter((e) => e.kind === 'folder').map((e) => e.id);
    for (const id of folderIds) collapsedRef.current.add(id);
    persistCollapsed();
    setExpandedFolderIds(new Set());
  };

  const startAddFolder = (parentId: string | null = null) => {
    if (addingFolder) return;
    guardDirty(() => {
      closeSearch();
      setNarrowPane('tree');
      if (parentId) {
        collapsedRef.current.delete(parentId);
        persistCollapsed();
        setExpandedFolderIds((prev) => {
          if (prev.has(parentId)) return prev;
          const next = new Set(prev);
          next.add(parentId);
          return next;
        });
      }
      patch({
        addingFolder: true,
        addingFolderParentId: parentId,
        newFolderName: '',
        renamingFolderId: null,
        renamingSiteId: null,
      });
    });
  };

  const startAddFolderFromToolbar = () => {
    startAddFolder(null);
  };

  const startAddBookmarkFromToolbar = () => {
    const parentId =
      selectedEntry?.kind === 'folder'
        ? selectedEntry.id
        : selectedEntry
          ? (selectedEntry.parentId ?? null)
          : null;
    guardDirty(() => openNewDraftImmediate(parentId));
  };

  const startRenameFolder = (folder: ManagedSite) => {
    const isCurrent = folder.id === selectedId;
    const begin = () =>
      patch({
        addingFolder: false,
        addingFolderParentId: null,
        renameFolderName: isCurrent ? folderBaselineRef.current.name || folder.name : folder.name,
        renamingFolderId: folder.id,
        renamingSiteId: null,
      });
    if (isCurrent && isDirty) {
      guardDirty(begin);
      return;
    }
    begin();
  };

  const startRenameSite = (site: ManagedSite) => {
    const isCurrent = site.id === selectedId;
    const begin = () =>
      patch({
        addingFolder: false,
        addingFolderParentId: null,
        renameSiteName: isCurrent ? editorBaselineRef.current.name.trim() || site.name : site.name,
        renamingFolderId: null,
        renamingSiteId: site.id,
      });
    if (isCurrent && isDirty) {
      guardDirty(begin);
      return;
    }
    begin();
  };

  const requestScopeChange = (nextScope: SiteManagerKind) => {
    if (nextScope === activeScope) return;
    guardDirty(() => {
      pendingSelectIdRef.current = null;
      closeSearch();
      setActiveScope(nextScope);
      setNarrowPane('tree');
      const nextEntries = sortManagedEntries(
        entriesForManager(entries, nextScope),
        loadSortMode(nextScope),
      );
      const rememberedId = lastSelectedByScopeRef.current[nextScope] ?? null;
      const remembered = rememberedId
        ? (nextEntries.find((e) => e.id === rememberedId) ?? null)
        : null;
      if (remembered) {
        selectEntryImmediate(remembered, false);
      } else {
        setSelectedId(null);
        setSelectedIds(new Set());
        selectionAnchorRef.current = null;
        setFocusedRowId(null);
        patch({ error: '' });
      }
    });
  };

  const requestClose = () => {
    if (saving) return;
    guardDirty(onClose);
  };

  const requestConnect = (site: ManagedSite) => {
    guardDirty(() => onConnect(site));
  };

  const moreMenuItems: MenuItem[] = [
    {
      id: 'expand-all',
      label: t('siteManagerDialog.expandAllFolders'),
      disabled: folderCount === 0 || isSearching,
      onClick: expandAllFolders,
    },
    {
      id: 'collapse-all',
      label: t('siteManagerDialog.collapseAllFolders'),
      disabled: folderCount === 0 || isSearching,
      onClick: collapseAllFolders,
    },
    { separator: true },
    {
      id: 'import-bookmarks',
      label: t('siteManagerDialog.importBookmarks'),
      onClick: () => setShowImportOptions(true),
    },
    {
      id: 'export-bookmarks',
      label: t('siteManagerDialog.exportBookmarks'),
      onClick: () => setShowExportOptions(true),
    },
  ];

  const sharedEditorProps = {
    form,
    folders: displayEntries.filter((entry) => entry.kind === 'folder'),
    pendingFolderName,
    onPendingFolderChange: setPendingFolderName,
    inlineFolderDraft,
    onInlineFolderDraftChange: setInlineFolderDraft,
    fieldErrors,
    focusFieldSignal,
    onClearFieldError: clearFieldError,
    setForm,
    onField: handleField,
    onProtocolChange: handleProtocolChange,
    onChooseKeyFile: chooseKeyFile,
    onClearKeyFile: () => setRsaKeySelected(false),
    onChooseCaCertFile: chooseCaCertFile,
    onChooseLocalPath: chooseLocalPath,
    onRevealSecret: revealSavedSecret,
    onClearSecret: clearSecret,
    onSecretDraftChange: syncSecretDirty,
    secretsChanged,
    rsaKeySelected,
    passwordRef,
    keyPassphraseRef,
    t,
  };

  const duplicateConfirmDialog = pendingDuplicate && (
    <ConfirmDialog
      title={t(
        isLocalPathManager
          ? 'siteManagerDialog.duplicateLocalPathTitle'
          : 'siteManagerDialog.duplicateTitle',
      )}
      message={t(
        isLocalPathManager
          ? 'siteManagerDialog.duplicateLocalPathWarning'
          : 'siteManagerDialog.duplicateWarning',
        { name: isolate(pendingDuplicate.name) },
      )}
      confirmLabel={t('siteManagerDialog.saveAnyway')}
      danger={false}
      onConfirm={() => {
        const afterSave = pendingAfterDuplicateRef.current ?? undefined;
        pendingAfterDuplicateRef.current = null;
        setPendingDuplicate(null);
        void handleSubmit(true, undefined, undefined, afterSave);
      }}
      onClose={() => {
        pendingAfterDuplicateRef.current = null;
        setPendingDuplicate(null);
      }}
    />
  );

  // Compact single-column Save dialog (`★` button from pane toolbar).
  if (isCompactSave) {
    return (
      <>
        <Modal
          title={
            isLocalPathManager
              ? t('siteManagerDialog.titleNewLocalPath')
              : t('siteManagerDialog.titleNew')
          }
          onClose={requestClose}
          className="modal-site-manager modal-site-manager-compact"
          closeDisabled={saving}
          footer={
            <ModalFooterActions
              onCancel={requestClose}
              confirmForm={siteFormId}
              confirmLabel={t('common.save')}
              cancelDisabled={saving}
              confirmDisabled={saving}
            />
          }
        >
          <div className="site-manage-editor-area">
            <div className="site-manage-editor-scroll">
              <SiteEditor
                key={`compact-${editorResetSeq}`}
                formId={siteFormId}
                isNew
                onSubmit={handler(() => void handleSubmit())}
                {...sharedEditorProps}
                autoFocusName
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
        </Modal>

        {duplicateConfirmDialog}
        {pendingDirtyAction && (
          <UnsavedChangesDialog
            message={t(
              isLocalPathManager
                ? 'siteManagerDialog.unsavedLocalPathChangesMessage'
                : 'siteManagerDialog.unsavedChangesMessage',
            )}
            defaultFocus="cancel"
            onSave={() => {
              setPendingDirtyAction(null);
              void handleSubmit(false, readSecrets());
            }}
            onDiscard={() => {
              setPendingDirtyAction(null);
              discardCurrentChanges();
            }}
            onCancel={() => setPendingDirtyAction(null)}
          />
        )}
      </>
    );
  }

  const showNarrowBack = isNarrow && narrowPane === 'inspector';
  const inspectorTitle =
    selectedId === '__new__'
      ? form.name.trim() ||
        t(isLocalPathManager ? 'siteManagerDialog.titleNewLocalPath' : 'siteManagerDialog.titleNew')
      : (selectedEntry?.name ?? '');

  const modalTitle = showNarrowBack
    ? inspectorTitle
    : t(
        isLocalPathManager ? 'siteManagerDialog.titleLocalPathList' : 'siteManagerDialog.titleList',
      );

  onDragActivateRef.current = (dragId: string) => {
    if (!selectedIds.has(dragId) && !isDirty) {
      const dragged = entriesById.get(dragId);
      if (dragged) selectEntryImmediate(dragged, false);
    }
  };

  const hasNoSearchMatches =
    isSearching && !isDirty && selectedId !== '__new__' && visibleTreeRows.length === 0;
  const selectedHiddenBySearch =
    isSearching &&
    !isDirty &&
    selectedId !== '__new__' &&
    (isMultiSelected
      ? ![...selectedIds].some((id) => visibleRowIdSet.has(id))
      : selectedId !== null && !visibleRowIdSet.has(selectedId));

  const showFooterActions = !isNarrow || narrowPane === 'inspector';
  const showingSiteEditor =
    !hasNoSearchMatches &&
    !selectedHiddenBySearch &&
    !isMultiSelected &&
    (selectedId === '__new__' || Boolean(selectedEntry && selectedEntry.kind !== 'folder'));
  const showingFolderEditor =
    !hasNoSearchMatches &&
    !selectedHiddenBySearch &&
    !isMultiSelected &&
    Boolean(selectedEntry && selectedEntry.kind === 'folder');
  const showDirtyActions =
    (showingSiteEditor && (selectedId === '__new__' || siteDirty)) ||
    (showingFolderEditor && folderDirty);

  const selectedListEntries = isMultiSelected
    ? [...selectedIds]
        .map((id) => entriesById.get(id))
        .filter((entry): entry is ManagedSite => entry != null)
    : [];
  const multiSelectedFolderCount = selectedListEntries.filter((e) => e.kind === 'folder').length;
  const multiEffectiveIds = isMultiSelected
    ? resolveEffectiveDragIds(
        selectedIds,
        [...selectedIds][0] ?? '',
        entriesById,
        visibleTreeRows.map((row) => row.id),
      )
    : [];
  const multiFolderOptions = isMultiSelected ? orderedFolderOptions(localEntries) : [];
  const multiMoveItems: MenuItem[] = isMultiSelected
    ? moveEntriesMenuItems(
        multiEffectiveIds,
        multiFolderOptions,
        localEntries,
        entriesById,
        containers,
        t,
        (targetFolderId) => {
          if (targetFolderId) expandFolder(targetFolderId);
          void reparentEntries(multiEffectiveIds, targetFolderId);
        },
      )
    : [];

  const noticeStatusNode = (
    <div
      ref={(el) => {
        footerRef.current = el;
        footerFitRef.current = el;
      }}
      className={`site-manager-footer${footerTruncated ? ' truncated' : ''}`}
      role={notice ? 'status' : undefined}
    >
      {notice && <NoticeText key={notice.id} notice={notice} short={footerFitLevel >= 1} />}
    </div>
  );

  const closeDisabled = !!pendingDelete || saving || activeId != null;

  const modalFooterNode = (
    <>
      {notice && noticeStatusNode}
      {showFooterActions && showDirtyActions ? (
        <div className="bm-footer-btns">
          <button
            type="button"
            className="btn"
            data-action="discard-changes"
            disabled={saving}
            onClick={discardCurrentChanges}
          >
            {t(selectedId === '__new__' ? 'common.cancel' : 'siteManagerDialog.discard')}
          </button>
          <button
            type="submit"
            form={showingFolderEditor ? folderFormId : siteFormId}
            className="btn btn-primary"
            data-action="save-changes"
            disabled={saving}
          >
            {t('common.save')}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="btn"
          data-action="close-manager"
          onClick={requestClose}
          disabled={closeDisabled}
        >
          {t('common.close')}
        </button>
      )}
    </>
  );

  const errorStripNode =
    errors.length > 0 ? (
      <StatusStripMessage
        className="site-manager-error"
        items={errors}
        formatTime={formatLogTime.clock}
        onDismissItem={dismissError}
      />
    ) : null;
  const showErrorInSidebar = isNarrow && narrowPane === 'tree';

  return (
    <>
      <Modal
        title={modalTitle}
        onClose={requestClose}
        className={`modal-site-manager${isNarrow ? ' is-narrow' : ''}`}
        closeDisabled={closeDisabled}
        footer={modalFooterNode}
      >
        <div className="bm-body" data-narrow-pane={narrowPane} data-scope={activeScope}>
          {/* Left column: Scope + Search & actions + Tree */}
          <aside
            className="bm-sidebar"
            aria-label={t(
              isLocalPathManager
                ? 'siteManagerDialog.titleLocalPathList'
                : 'siteManagerDialog.titleList',
            )}
          >
            <div className={`site-manage-toolbar${searchOpen ? ' search-open' : ''}`}>
              <div className="bm-search-row">
                <div className="site-manage-sort-search">
                  <button
                    type="button"
                    className={`btn btn-icon site-manage-search-toggle${searchOpen ? ' active' : ''}`}
                    data-action="toggle-search"
                    data-tooltip={t(
                      searchOpen
                        ? 'siteManagerDialog.closeSearch'
                        : 'siteManagerDialog.searchPlaceholder',
                    )}
                    aria-label={t(
                      searchOpen
                        ? 'siteManagerDialog.closeSearch'
                        : 'siteManagerDialog.searchPlaceholder',
                    )}
                    aria-pressed={searchOpen}
                    onClick={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
                  >
                    <Icon name="search" size={13} />
                  </button>
                  <SortModeSelect
                    value={sortMode}
                    onChange={setSortMode}
                    t={t}
                    allowProtocol={!isLocalPathManager}
                  />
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
                      e.preventDefault();
                      e.stopPropagation();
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
                      data-action="add-item"
                      data-tooltip={t(
                        isLocalPathManager
                          ? 'siteManagerDialog.addLocalBookmark'
                          : 'siteManagerDialog.addBookmark',
                      )}
                      aria-label={t(
                        isLocalPathManager
                          ? 'siteManagerDialog.addLocalBookmark'
                          : 'siteManagerDialog.addBookmark',
                      )}
                      disabled={saving}
                      onClick={startAddBookmarkFromToolbar}
                    >
                      <Icon name="starPlus" size={14} />
                    </button>
                    <button
                      ref={addFolderButtonRef}
                      type="button"
                      className="btn btn-icon"
                      data-action="add-folder"
                      data-tooltip={t('siteManagerDialog.newFolder')}
                      aria-label={t('siteManagerDialog.newFolder')}
                      disabled={saving}
                      onMouseDown={(event) => addingFolder && event.preventDefault()}
                      onClick={startAddFolderFromToolbar}
                    >
                      <Icon name="folderPlus" size={14} />
                    </button>
                    <div className="bm-more-anchor" ref={moreMenu.rootRef}>
                      <button
                        type="button"
                        ref={moreMenu.triggerRef}
                        className={`btn btn-icon${moreMenu.open ? ' active' : ''}`}
                        data-action="more-actions"
                        data-tooltip={t('siteManagerDialog.moreActions')}
                        aria-label={t('siteManagerDialog.moreActions')}
                        aria-haspopup="menu"
                        aria-expanded={moreMenu.open}
                        onClick={() => moreMenu.setOpen((open) => !open)}
                      >
                        <Icon name="moreHorizontal" size={14} />
                      </button>
                      {moreMenu.open &&
                        moreMenu.panelPos &&
                        createPortal(
                          <div
                            ref={moreMenu.panelRef}
                            className="menu-dropdown menu-portal bm-more-dropdown"
                            style={{
                              top: moreMenu.panelPos.top,
                              insetInlineStart: moreMenu.panelPos.inlineStart,
                            }}
                          >
                            <MenuItems
                              items={moreMenuItems}
                              onAction={() => moreMenu.setOpen(false)}
                            />
                          </div>,
                          document.body,
                        )}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <SiteTree
              visibleRows={visibleTreeRows}
              isLocalPathManager={isLocalPathManager}
              isNarrow={isNarrow}
              showEmptyState={isNarrow && selectedId !== '__new__'}
              onEmptyAddItem={() => openNewDraftImmediate(null)}
              onEmptyImport={() => setShowImportOptions(true)}
              searchQuery={searchQuery}
              selectedId={selectedId}
              selectedIds={selectedIds}
              focusedRowId={focusedRowId}
              onFocusRow={setFocusedRowId}
              onSelect={handleTreeSelect}
              onContextSelect={(entry) => {
                if (!isDirty) selectEntryImmediate(entry, false);
              }}
              onExtendRange={extendSelectionRange}
              onToggleSelect={toggleSelectEntry}
              onSelectAll={selectAllVisible}
              onClearSelection={handleClearSelection}
              onClearMultiSelection={collapseMultiSelection}
              onRowPointerDown={handleRowPointerDown}
              activeId={activeId}
              activeDragIds={activeDragIds}
              activeEntry={activeEntry}
              overlayRect={overlayRect}
              canCollapseSource={canCollapseSource}
              localEntries={localEntries}
              addingFolder={addingFolder}
              addingFolderParentId={addingFolderParentId}
              newFolderName={newFolderName}
              onNewFolderNameChange={setNewFolderName}
              onCommitAddFolder={commitAddFolder}
              onCancelAddFolder={() => {
                const hadParent = Boolean(addingFolderParentId);
                setAddingFolder(false);
                setAddingFolderParentId(null);
                setError('');
                if (!hadParent) addFolderButtonRef.current?.focus();
              }}
              containers={containers}
              dragContentHeight={dragContentHeight}
              entriesById={entriesById}
              expandedFolderIds={expandedFolderIds}
              renamingFolderId={renamingFolderId}
              renameFolderName={renameFolderName}
              renamingSiteId={renamingSiteId}
              renameSiteName={renameSiteName}
              dropTargetFolderId={dropTargetFolderId}
              dropTargetRoot={dropTargetRoot}
              rowShifts={rowShifts}
              onRenameFolderNameChange={setRenameFolderName}
              onCommitRenameFolder={commitRenameFolder}
              onCancelRenameFolder={() => {
                setRenamingFolderId(null);
                setError('');
              }}
              onRenameSiteNameChange={setRenameSiteName}
              onCommitRenameSite={commitRenameSite}
              onCancelRenameSite={() => {
                setRenamingSiteId(null);
                setError('');
              }}
              onStartRenameSite={startRenameSite}
              onToggleFolder={toggleFolder}
              onStartRenameFolder={startRenameFolder}
              onRequestDelete={setPendingDelete}
              onRequestDeleteMultiple={setPendingDelete}
              onConnect={requestConnect}
              onDuplicate={(site) => guardDirty(() => reportRejection(duplicateSite(site)))}
              onMoveToFolder={(site, targetFolderId) => {
                if (targetFolderId) expandFolder(targetFolderId);
                void reparentEntry(site.id, 'site', targetFolderId);
              }}
              onMoveMultipleToFolder={(ids, targetFolderId) => {
                if (targetFolderId) expandFolder(targetFolderId);
                void reparentEntries(ids, targetFolderId);
              }}
              onCreateInFolder={(folderId) => guardDirty(() => openNewDraftImmediate(folderId))}
              onCreateSubfolderInFolder={(folderId) => startAddFolder(folderId)}
              onCreateRootBookmark={() => guardDirty(() => openNewDraftImmediate(null))}
              onCreateRootFolder={() => startAddFolder(null)}
              onMoveEntry={sortMode === 'manual' ? moveEntryBy : undefined}
              reorderEnabled={sortMode === 'manual'}
              registerRowNode={registerRowNode}
              registerRootZoneNode={registerRootZoneNode}
              registerOverlayNode={registerOverlayNode}
              t={t}
            />

            {showErrorInSidebar && errorStripNode}

            <div
              className="bm-scope-switch"
              role="tablist"
              aria-label={t('siteManagerDialog.scopeLabel')}
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeScope === 'bookmarks'}
                data-scope="bookmarks"
                className={`bm-scope-tab${activeScope === 'bookmarks' ? ' active' : ''}`}
                onClick={() => requestScopeChange('bookmarks')}
              >
                {t('siteManagerDialog.scopeServers')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeScope === 'localPaths'}
                data-scope="localPaths"
                className={`bm-scope-tab${activeScope === 'localPaths' ? ' active' : ''}`}
                onClick={() => requestScopeChange('localPaths')}
              >
                {t('siteManagerDialog.scopeLocalPaths')}
              </button>
            </div>
          </aside>

          {/* Right column: Inspector */}
          <section className="bm-inspector" aria-label={t('siteManagerDialog.inspectorRegion')}>
            {showNarrowBack && (
              <div className="bm-narrow-bar">
                <button
                  type="button"
                  className="btn btn-ghost bm-narrow-back"
                  data-action="narrow-back"
                  onClick={() => guardDirty(() => setNarrowPane('tree'))}
                >
                  <Icon name="chevronLeft" size={14} />
                  <span>
                    {t(
                      isLocalPathManager
                        ? 'siteManagerDialog.scopeLocalPaths'
                        : 'siteManagerDialog.scopeServers',
                    )}
                  </span>
                </button>
              </div>
            )}
            {hasNoSearchMatches ? (
              <div className="bm-empty-inspector" />
            ) : selectedHiddenBySearch ? (
              <div className="bm-empty-inspector">
                <div className="bm-unselected-hint">
                  {t(
                    isLocalPathManager
                      ? 'siteManagerDialog.selectLocalPathHint'
                      : 'siteManagerDialog.selectItemHint',
                  )}
                </div>
              </div>
            ) : isMultiSelected ? (
              <div className="bm-empty-inspector bm-multi-inspector">
                <div className="bm-multi-header">
                  <div className="bm-empty-title bm-multi-title">
                    {formatBranchSummary(
                      multiSelectedFolderCount,
                      selectedListEntries.length - multiSelectedFolderCount,
                      isLocalPathManager,
                      t,
                    )}
                  </div>
                </div>
                <div className="bm-empty-actions bm-multi-actions">
                  <div className="bm-more-anchor" ref={multiMoveMenu.rootRef}>
                    <button
                      type="button"
                      ref={multiMoveMenu.triggerRef}
                      className={`btn bm-dropdown-btn${multiMoveMenu.open ? ' active' : ''}`}
                      data-action="move-selected"
                      disabled={
                        saving || multiMoveItems.every((item) => item.disabled || item.separator)
                      }
                      aria-haspopup="menu"
                      aria-expanded={multiMoveMenu.open}
                      onClick={() => multiMoveMenu.setOpen((open) => !open)}
                    >
                      <span>{t('siteManagerDialog.moveToFolder')}</span>
                      <span className="bm-dropdown-caret" aria-hidden="true">
                        <Icon name="chevronDown" size={11} />
                      </span>
                    </button>
                    {multiMoveMenu.open &&
                      multiMoveMenu.panelPos &&
                      createPortal(
                        <div
                          ref={multiMoveMenu.panelRef}
                          className="menu-dropdown menu-portal bm-more-dropdown"
                          style={{
                            top: multiMoveMenu.panelPos.top,
                            insetInlineStart: multiMoveMenu.panelPos.inlineStart,
                          }}
                        >
                          <MenuItems
                            items={multiMoveItems}
                            onAction={() => multiMoveMenu.setOpen(false)}
                          />
                        </div>,
                        document.body,
                      )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-danger-reveal"
                    data-action="delete-selected"
                    disabled={saving}
                    onClick={() =>
                      setPendingDelete(
                        selectedListEntries.map((entry) => ({
                          kind: entry.kind === 'folder' ? 'folder' : 'site',
                          id: entry.id,
                          name: entry.name,
                        })),
                      )
                    }
                  >
                    {t('paneMenu.delete')}
                  </button>
                </div>
                {multiSelectedFolderCount > 0 && (
                  <p className="folder-safe-note">
                    {t(
                      isLocalPathManager
                        ? 'siteManagerDialog.folderInspector.deleteLocalPathNote'
                        : 'siteManagerDialog.folderInspector.deleteNote',
                    )}
                  </p>
                )}
              </div>
            ) : selectedId === '__new__' || (selectedEntry && selectedEntry.kind !== 'folder') ? (
              <div className="bm-inspector-scroll">
                {selectedId === '__new__' && !showNarrowBack && (
                  <div className="bm-draft-heading">
                    {t(
                      isLocalPathManager
                        ? 'siteManagerDialog.titleNewLocalPath'
                        : 'siteManagerDialog.titleNew',
                    )}
                  </div>
                )}
                <SiteEditor
                  key={`${activeSiteEditingId ?? 'site'}-${editorResetSeq}`}
                  formId={siteFormId}
                  isNew={selectedId === '__new__'}
                  onSubmit={handler(() => {
                    if (selectedId !== '__new__' && !siteDirty) return;
                    pendingAfterDuplicateRef.current = null;
                    void handleSubmit();
                  })}
                  {...sharedEditorProps}
                  autoFocusName={autoFocusNewName}
                />
              </div>
            ) : selectedEntry && selectedEntry.kind === 'folder' ? (
              <FolderInspector
                formId={folderFormId}
                onSubmit={handler(() => {
                  if (!folderDirty) return;
                  void handleSaveFolderInspector();
                })}
                folder={selectedEntry}
                draft={folderDraft}
                error={folderFieldError || undefined}
                focusErrorSeq={folderErrorFocusSeq}
                entries={localEntries}
                entriesById={entriesById}
                isLocalPathManager={isLocalPathManager}
                saving={saving}
                onChange={(next) => {
                  setFolderFieldError('');
                  setFolderDraft(next);
                }}
                onCreateItemHere={(folderId) => guardDirty(() => openNewDraftImmediate(folderId))}
                onCreateSubfolderHere={(folderId) => startAddFolder(folderId)}
                onRequestDelete={setPendingDelete}
                t={t}
              />
            ) : localEntries.length === 0 ? (
              <div className="bm-empty-inspector">
                <div className="bm-empty-title">
                  {t(isLocalPathManager ? 'siteManager.emptyLocalPaths' : 'siteManager.emptyList')}
                </div>
                <div className="bm-empty-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-action="empty-add-item"
                    disabled={saving}
                    onClick={() => openNewDraftImmediate(null)}
                  >
                    {t(
                      isLocalPathManager
                        ? 'siteManagerDialog.addLocalBookmark'
                        : 'siteManagerDialog.addBookmark',
                    )}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    data-action="empty-import"
                    onClick={() => setShowImportOptions(true)}
                  >
                    {t('siteManagerDialog.importBookmarks')}
                  </button>
                </div>
              </div>
            ) : (
              <div className="bm-empty-inspector">
                <div className="bm-unselected-hint">
                  {t(
                    isLocalPathManager
                      ? 'siteManagerDialog.selectLocalPathHint'
                      : 'siteManagerDialog.selectItemHint',
                  )}
                </div>
              </div>
            )}
            {!showErrorInSidebar && errorStripNode}
          </section>
        </div>
      </Modal>

      {pendingDelete &&
        (Array.isArray(pendingDelete) ? (
          <ConfirmDialog
            title={t('paneMenu.delete')}
            message={
              pendingDelete.some((item) => item.kind === 'folder')
                ? `${t('confirm.deleteSelected', { count: pendingDelete.length })}\n${t(
                    isLocalPathManager
                      ? 'siteManagerDialog.folderInspector.deleteLocalPathNote'
                      : 'siteManagerDialog.folderInspector.deleteNote',
                  )}`
                : t('confirm.deleteSelected', { count: pendingDelete.length })
            }
            confirmLabel={t('paneMenu.delete')}
            defaultFocus="cancel"
            onConfirm={handleDelete}
            onClose={() => setPendingDelete(null)}
          />
        ) : (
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
                ? isLocalPathManager
                  ? 'siteManagerDialog.confirmDeleteLocalPathFolder'
                  : 'siteManagerDialog.confirmDeleteFolder'
                : isLocalPathManager
                  ? 'siteManager.confirmDeleteLocalPath'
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
            defaultFocus="cancel"
            onConfirm={handleDelete}
            onClose={() => setPendingDelete(null)}
          />
        ))}

      {duplicateConfirmDialog}

      {pendingDirtyAction && (
        <UnsavedChangesDialog
          message={t(
            selectedIsFolder
              ? 'siteManagerDialog.unsavedFolderChangesMessage'
              : isLocalPathManager
                ? 'siteManagerDialog.unsavedLocalPathChangesMessage'
                : 'siteManagerDialog.unsavedChangesMessage',
          )}
          defaultFocus="cancel"
          onSave={() => {
            const next = pendingDirtyAction;
            setPendingDirtyAction(null);
            if (selectedIsFolder) {
              void handleSaveFolderInspector().then((ok) => {
                if (ok) next();
              });
            } else {
              pendingAfterDuplicateRef.current = next;
              void handleSubmit(false, readSecrets(), undefined, () => {
                pendingAfterDuplicateRef.current = null;
                next();
              });
            }
          }}
          onDiscard={() => {
            const next = pendingDirtyAction;
            setPendingDirtyAction(null);
            discardCurrentChanges();
            next();
          }}
          onCancel={() => setPendingDirtyAction(null)}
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
