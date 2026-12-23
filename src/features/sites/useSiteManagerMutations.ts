import type { Dispatch, SetStateAction } from 'react';
import { useCallback, useState } from 'react';
import type { SavedSite, SiteMutationResult } from '../../platform/api/sites.ts';
import { commandResultError, friendlyError } from '../../shared/errorMessages.ts';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import {
  createSiteForm,
  normalizeSiteForm,
  PENDING_FOLDER_ID,
  validateSiteForm,
} from './siteForm.ts';
import type { SiteFormErrors } from './siteForm.ts';
import { findProbableDuplicate, folderDepth, normalizeFolderName } from './siteManagerModel.ts';
import type { SiteDeleteTarget, SiteManagerDialogState } from './useSiteManagerDialogState.ts';

type DialogController = SiteManagerDialogState & {
  setAddingFolder: Dispatch<SetStateAction<boolean>>;
  setAddingFolderParentId: Dispatch<SetStateAction<string | null>>;
  setEditingId: Dispatch<SetStateAction<string | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setForm: Dispatch<SetStateAction<SiteManagerDialogState['form']>>;
  setPendingDelete: Dispatch<SetStateAction<SiteManagerDialogState['pendingDelete']>>;
  setRenamingFolderId: Dispatch<SetStateAction<string | null>>;
  setRenamingSiteId: Dispatch<SetStateAction<string | null>>;
  setSaving: Dispatch<SetStateAction<boolean>>;
};

interface UseSiteManagerMutationsOptions {
  dialog: DialogController;
  entries: readonly ManagedSite[];
  isLocalPathManager: boolean;
  readPendingFolderName: () => string;
  clearPendingFolder: () => void;
  onValidationFailed: (errors: SiteFormErrors) => void;
  readSecrets: () => { password: string; keyPassphrase: string };
  saveFailedMessage: string;
  onSave: (payload: SavedSite) => Promise<SiteMutationResult | undefined>;
  onDelete: (id: string) => Promise<SiteMutationResult | undefined>;
  onSaveFolder: (payload: SavedSite) => Promise<SiteMutationResult | undefined>;
  onDeleteFolder: (id: string) => Promise<SiteMutationResult | undefined>;
  onVaultUnlockRequired: (retry: () => void) => void;
  setLocalEntries: Dispatch<SetStateAction<ManagedSite[]>>;
  onFolderDeleted: (id: string) => void;
  onSiteSaved?: (savedId: string | undefined, resolvedParentId: string | null) => void;
  onFolderCreated?: (folderId: string | undefined) => void;
  onEntryDeleted?: (target: SiteDeleteTarget) => void;
}

const causeMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';

export interface SiteManagerMutationsModel {
  commitAddFolder: () => Promise<void>;
  commitRenameFolder: (folder: ManagedSite) => Promise<void>;
  commitRenameSite: (site: ManagedSite) => Promise<void>;
  handleDelete: () => void;
  handleSubmit: (
    allowDuplicate?: boolean,
    secrets?: { password: string; keyPassphrase: string },
    resolvedParentId?: string | null,
    onSavedCallback?: () => void,
  ) => Promise<boolean>;
  pendingDuplicate: ManagedSite | null;
  setPendingDuplicate: Dispatch<SetStateAction<ManagedSite | null>>;
}

export function useSiteManagerMutations({
  dialog,
  entries,
  isLocalPathManager,
  readPendingFolderName,
  clearPendingFolder,
  onValidationFailed,
  readSecrets,
  saveFailedMessage,
  onSave,
  onDelete,
  onSaveFolder,
  onDeleteFolder,
  onVaultUnlockRequired,
  setLocalEntries,
  onFolderDeleted,
  onSiteSaved,
  onFolderCreated,
  onEntryDeleted,
}: UseSiteManagerMutationsOptions): SiteManagerMutationsModel {
  const [pendingDuplicate, setPendingDuplicate] = useState<ManagedSite | null>(null);
  const {
    addingFolderParentId,
    editingId,
    form,
    newFolderName,
    pendingDelete,
    renameFolderName,
    renameSiteName,
    saving,
    setAddingFolder,
    setAddingFolderParentId,
    setError,
    setForm,
    setPendingDelete,
    setRenamingFolderId,
    setRenamingSiteId,
    setSaving,
  } = dialog;

  const handleSubmit = useCallback(
    async (
      allowDuplicate = false,
      secrets = readSecrets(),
      resolvedParentId?: string | null,
      onSavedCallback?: () => void,
    ): Promise<boolean> => {
      if (saving) return false;
      const validationErrors = validateSiteForm(form);
      if (Object.keys(validationErrors).length > 0) {
        onValidationFailed(validationErrors);
        return false;
      }
      const pendingFolder = resolvedParentId === undefined ? readPendingFolderName().trim() : '';
      const existingFolder = pendingFolder
        ? entries.find(
            (entry) =>
              entry.kind === 'folder' &&
              (entry.parentId || null) === null &&
              normalizeFolderName(entry.name) === normalizeFolderName(pendingFolder),
          )
        : undefined;
      let effectiveParentId =
        resolvedParentId !== undefined
          ? resolvedParentId
          : existingFolder
            ? existingFolder.id
            : form.parentId === PENDING_FOLDER_ID
              ? null
              : form.parentId;
      const draftPayload = normalizeSiteForm(
        { ...form, parentId: effectiveParentId },
        editingId,
        secrets,
      );
      const duplicate = findProbableDuplicate(entries, draftPayload, draftPayload.id);
      if (duplicate && allowDuplicate !== true) {
        setPendingDuplicate(duplicate);
        return false;
      }
      setSaving(true);
      setError('');
      try {
        // Create the deferred folder right before saving the bookmark so Cancel
        // leaves no stray empty folder, then pin its real id before saving so a
        // vault-unlock retry or save failure cannot create a duplicate folder.
        if (pendingFolder && !existingFolder) {
          const folderResult = await onSaveFolder({
            name: pendingFolder,
            parentId: null,
            managerScope: isLocalPathManager ? 'localPaths' : 'bookmarks',
          });
          if (!folderResult?.ok || !folderResult.id) {
            setError(friendlyError(commandResultError(folderResult ?? {})) || saveFailedMessage);
            return false;
          }
          effectiveParentId = folderResult.id;
          clearPendingFolder();
          setForm((current) => ({ ...current, parentId: effectiveParentId }));
        } else if (existingFolder && form.parentId === PENDING_FOLDER_ID) {
          clearPendingFolder();
          setForm((current) => ({ ...current, parentId: effectiveParentId }));
        }
        const payload = normalizeSiteForm(
          { ...form, parentId: effectiveParentId },
          editingId,
          secrets,
        );
        const result = await onSave(payload);
        if (!result?.ok) {
          if (result?.errorCode === 'vaultLocked') {
            // The retry keeps the password read now: unlocking with Windows Hello
            // takes the focus away, and the fields clear when the window loses it.
            onVaultUnlockRequired(
              () => void handleSubmit(allowDuplicate, secrets, effectiveParentId, onSavedCallback),
            );
            return false;
          }
          // Declining the backend's confirmation is not a failure to report:
          // the user cancelled it themselves and nothing was saved.
          if (result?.errorCode !== 'cancelled')
            setError(friendlyError(commandResultError(result ?? {})) || saveFailedMessage);
          return false;
        }
        clearPendingFolder();
        onSiteSaved?.(result.id ?? payload.id, effectiveParentId);
        onSavedCallback?.();
        return true;
      } catch (cause) {
        setError(causeMessage(cause) || saveFailedMessage);
        return false;
      } finally {
        setSaving(false);
      }
    },
    [
      clearPendingFolder,
      editingId,
      entries,
      form,
      isLocalPathManager,
      onSave,
      onSaveFolder,
      onSiteSaved,
      onValidationFailed,
      onVaultUnlockRequired,
      readPendingFolderName,
      readSecrets,
      saveFailedMessage,
      saving,
      setError,
      setForm,
      setSaving,
    ],
  );

  const deleteEntries = useCallback(
    async (targets: SiteDeleteTarget[]) => {
      if (targets.length === 0) return;
      // Delete bookmarks first, then folders deepest-first so deleting a parent
      // never churns children that are also queued for deletion in the same batch.
      const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
      const ordered = [...targets].sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'site' ? -1 : 1;
        if (a.kind === 'folder') {
          return folderDepth(b.id, entriesById) - folderDepth(a.id, entriesById);
        }
        return 0;
      });
      setSaving(true);
      try {
        for (let i = 0; i < ordered.length; i += 1) {
          const target = ordered[i]!;
          const result =
            target.kind === 'folder' ? await onDeleteFolder(target.id) : await onDelete(target.id);
          if (result?.ok === false) {
            // A bookmark's secrets leave the vault with it, which needs the vault open.
            if (result.errorCode === 'vaultLocked') {
              const remaining = ordered.slice(i);
              onVaultUnlockRequired(() => void deleteEntries(remaining));
              return;
            }
            setError(friendlyError(commandResultError(result)) || saveFailedMessage);
            return;
          }
          if (target.kind === 'folder') {
            onFolderDeleted(target.id);
            setLocalEntries((current) => {
              const deleted = current.find((entry) => entry.id === target.id);
              const grandparent = deleted?.parentId ?? null;
              return current
                .map((entry) =>
                  entry.parentId === target.id ? { ...entry, parentId: grandparent } : entry,
                )
                .filter((entry) => entry.id !== target.id);
            });
          } else {
            setLocalEntries((current) => current.filter((entry) => entry.id !== target.id));
          }
          onEntryDeleted?.(target);
        }
        setError('');
      } catch (cause) {
        setError(causeMessage(cause) || saveFailedMessage);
      } finally {
        setSaving(false);
      }
    },
    [
      entries,
      onDelete,
      onDeleteFolder,
      onEntryDeleted,
      onFolderDeleted,
      onVaultUnlockRequired,
      saveFailedMessage,
      setError,
      setLocalEntries,
      setSaving,
    ],
  );

  const handleDelete = useCallback(() => {
    const target = pendingDelete;
    if (!target) return;
    setPendingDelete(null);
    void deleteEntries(Array.isArray(target) ? target : [target]);
  }, [deleteEntries, pendingDelete, setPendingDelete]);

  const commitAddFolder = useCallback(async () => {
    if (saving) return;
    const name = newFolderName.trim();
    if (!name) {
      setAddingFolder(false);
      setAddingFolderParentId(null);
      return;
    }
    setSaving(true);
    try {
      const result = await onSaveFolder({
        name,
        parentId: addingFolderParentId,
        managerScope: isLocalPathManager ? 'localPaths' : 'bookmarks',
      });
      if (result?.ok === false) {
        setError(friendlyError(commandResultError(result)) || saveFailedMessage);
        return;
      }
      setAddingFolder(false);
      setAddingFolderParentId(null);
      setError('');
      onFolderCreated?.(result?.id);
    } catch (cause) {
      setError(causeMessage(cause) || saveFailedMessage);
    } finally {
      setSaving(false);
    }
  }, [
    addingFolderParentId,
    isLocalPathManager,
    newFolderName,
    onFolderCreated,
    onSaveFolder,
    saveFailedMessage,
    saving,
    setAddingFolder,
    setAddingFolderParentId,
    setError,
    setSaving,
  ]);

  const commitRenameFolder = useCallback(
    async (folder: ManagedSite) => {
      if (saving) return;
      const name = renameFolderName.trim();
      if (!name || name === folder.name) {
        setRenamingFolderId(null);
        return;
      }
      setSaving(true);
      try {
        const result = await onSaveFolder({
          id: folder.id,
          name,
          parentId: folder.parentId ?? null,
          managerScope: isLocalPathManager ? 'localPaths' : 'bookmarks',
        });
        if (result?.ok === false) {
          setError(friendlyError(commandResultError(result)) || saveFailedMessage);
          return;
        }
        setRenamingFolderId(null);
        setError('');
      } catch (cause) {
        setError(causeMessage(cause) || saveFailedMessage);
      } finally {
        setSaving(false);
      }
    },
    [
      isLocalPathManager,
      onSaveFolder,
      renameFolderName,
      saveFailedMessage,
      saving,
      setError,
      setRenamingFolderId,
      setSaving,
    ],
  );

  const commitRenameSite = useCallback(
    async (site: ManagedSite) => {
      if (saving) return;
      const name = renameSiteName.trim();
      if (!name || name === site.name) {
        setRenamingSiteId(null);
        return;
      }
      setSaving(true);
      try {
        const result = await onSave(normalizeSiteForm({ ...createSiteForm(site), name }, site.id));
        if (result?.ok === false) {
          if (result.errorCode === 'vaultLocked') {
            onVaultUnlockRequired(() => void commitRenameSite(site));
            return;
          }
          setError(friendlyError(commandResultError(result)) || saveFailedMessage);
          return;
        }
        setRenamingSiteId(null);
        setError('');
      } catch (cause) {
        setError(causeMessage(cause) || saveFailedMessage);
      } finally {
        setSaving(false);
      }
    },
    [
      onSave,
      onVaultUnlockRequired,
      renameSiteName,
      saveFailedMessage,
      saving,
      setError,
      setRenamingSiteId,
      setSaving,
    ],
  );

  return {
    commitAddFolder,
    commitRenameFolder,
    commitRenameSite,
    handleDelete,
    handleSubmit,
    pendingDuplicate,
    setPendingDuplicate,
  };
}
