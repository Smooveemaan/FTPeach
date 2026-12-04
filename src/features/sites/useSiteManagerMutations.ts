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
import { findProbableDuplicate } from './siteManagerModel.ts';
import type { SiteManagerDialogState } from './useSiteManagerDialogState.ts';

type DialogController = SiteManagerDialogState & {
  setAddingFolder: Dispatch<SetStateAction<boolean>>;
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
}

const causeMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';

export interface SiteManagerMutationsModel {
  commitAddFolder: () => Promise<void>;
  commitRenameFolder: (folder: ManagedSite) => Promise<void>;
  commitRenameSite: (site: ManagedSite) => Promise<void>;
  handleDelete: () => void;
  handleSubmit: (allowDuplicate?: boolean) => Promise<void>;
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
}: UseSiteManagerMutationsOptions): SiteManagerMutationsModel {
  const [pendingDuplicate, setPendingDuplicate] = useState<ManagedSite | null>(null);
  const {
    editingId,
    form,
    newFolderName,
    pendingDelete,
    renameFolderName,
    renameSiteName,
    saving,
    setAddingFolder,
    setEditingId,
    setError,
    setForm,
    setPendingDelete,
    setRenamingFolderId,
    setRenamingSiteId,
    setSaving,
  } = dialog;

  const handleSubmit = useCallback(
    async (allowDuplicate = false, secrets = readSecrets(), resolvedParentId?: string | null) => {
      if (saving) return;
      const validationErrors = validateSiteForm(form);
      if (Object.keys(validationErrors).length > 0) {
        onValidationFailed(validationErrors);
        return;
      }
      const pendingFolder = resolvedParentId === undefined ? readPendingFolderName().trim() : '';
      const existingFolder = pendingFolder
        ? entries.find(
            (entry) =>
              entry.kind === 'folder' &&
              entry.name.trim().toLowerCase() === pendingFolder.toLowerCase(),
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
        return;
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
            return;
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
              () => void handleSubmit(allowDuplicate, secrets, effectiveParentId),
            );
            return;
          }
          // Declining the backend's confirmation is not a failure to report:
          // the user cancelled it themselves and nothing was saved.
          if (result?.errorCode !== 'cancelled')
            setError(friendlyError(commandResultError(result ?? {})) || saveFailedMessage);
          return;
        }
        clearPendingFolder();
        setEditingId(null);
      } catch (cause) {
        setError(causeMessage(cause) || saveFailedMessage);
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
      onValidationFailed,
      onVaultUnlockRequired,
      readPendingFolderName,
      readSecrets,
      saveFailedMessage,
      saving,
      setEditingId,
      setError,
      setForm,
      setSaving,
    ],
  );

  const deleteEntry = useCallback(
    async (target: NonNullable<SiteManagerDialogState['pendingDelete']>) => {
      setSaving(true);
      try {
        const result =
          target.kind === 'folder' ? await onDeleteFolder(target.id) : await onDelete(target.id);
        if (result?.ok === false) {
          // A bookmark's secrets leave the vault with it, which needs the vault open.
          if (result.errorCode === 'vaultLocked') {
            onVaultUnlockRequired(() => void deleteEntry(target));
            return;
          }
          setError(friendlyError(commandResultError(result)) || saveFailedMessage);
          return;
        }
        if (target.kind === 'folder') {
          onFolderDeleted(target.id);
          setLocalEntries((current) =>
            current
              .map((entry) => (entry.parentId === target.id ? { ...entry, parentId: null } : entry))
              .filter((entry) => entry.id !== target.id),
          );
        } else {
          setLocalEntries((current) => current.filter((entry) => entry.id !== target.id));
        }
      } catch (cause) {
        setError(causeMessage(cause) || saveFailedMessage);
      } finally {
        setSaving(false);
      }
    },
    [
      onDelete,
      onDeleteFolder,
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
    setError('');
    void deleteEntry(target);
  }, [deleteEntry, pendingDelete, setError, setPendingDelete]);

  const commitAddFolder = useCallback(async () => {
    if (saving) return;
    const name = newFolderName.trim();
    if (!name) {
      setAddingFolder(false);
      return;
    }
    setSaving(true);
    try {
      const result = await onSaveFolder({
        name,
        parentId: null,
        managerScope: isLocalPathManager ? 'localPaths' : 'bookmarks',
      });
      if (result?.ok === false) {
        setError(friendlyError(commandResultError(result)) || saveFailedMessage);
        return;
      }
      setAddingFolder(false);
      setError('');
    } catch (cause) {
      setError(causeMessage(cause) || saveFailedMessage);
    } finally {
      setSaving(false);
    }
  }, [
    isLocalPathManager,
    newFolderName,
    onSaveFolder,
    saveFailedMessage,
    saving,
    setAddingFolder,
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
    [onSave, renameSiteName, saveFailedMessage, saving, setError, setRenamingSiteId, setSaving],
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
