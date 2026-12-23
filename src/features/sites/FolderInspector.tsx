import { useEffect, useId, useRef } from 'react';
import Icon from '../../components/Icon.tsx';
import SelectMenu from '../../components/SelectMenu.tsx';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import type { Translate } from '../../shared/translate.ts';
import {
  canCreateSubfolder,
  folderBranchStats,
  MAX_FOLDER_DEPTH,
  maxSubtreeDepth,
  orderedFolderOptions,
} from './siteManagerModel.ts';

export interface FolderDraft {
  name: string;
  parentId: string | null;
}

interface FolderInspectorProps {
  folder: ManagedSite;
  draft: FolderDraft;
  error?: string | undefined;
  focusErrorSeq?: number | undefined;
  entries: readonly ManagedSite[];
  entriesById: ReadonlyMap<string, ManagedSite>;
  isLocalPathManager: boolean;
  saving: boolean;
  onChange: (next: FolderDraft) => void;
  onCreateItemHere: (folderId: string) => void;
  onCreateSubfolderHere: (folderId: string) => void;
  t: Translate;
}

export default function FolderInspector({
  folder,
  draft,
  error,
  focusErrorSeq,
  entries,
  entriesById,
  isLocalPathManager,
  saving,
  onChange,
  onCreateItemHere,
  onCreateSubfolderHere,
  t,
}: FolderInspectorProps) {
  const idPrefix = useId();
  const nameId = `${idPrefix}-folder-name`;
  const errorId = `${idPrefix}-folder-error`;
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (focusErrorSeq) nameInputRef.current?.focus();
  }, [focusErrorSeq]);

  const stats = folderBranchStats(folder.id, entries);
  const canSubfolder = canCreateSubfolder(folder.id, entriesById);
  const summaryText = (() => {
    if (stats.subfolders === 0 && stats.totalItems === 0) {
      return t('filePane.emptyFolder');
    }
    const itemKey = isLocalPathManager
      ? 'siteManagerDialog.folderInspector.localPaths'
      : 'siteManagerDialog.folderInspector.bookmarks';
    if (stats.subfolders === 0) return t(itemKey, { count: stats.totalItems });
    const foldersText = t('filePane.summaryFolders', { count: stats.subfolders });
    if (stats.totalItems === 0) return foldersText;
    return t('filePane.summaryFoldersAndFiles', {
      folders: foldersText,
      files: t(itemKey, { count: stats.totalItems }),
    });
  })();
  const maxAllowedParentDepth = MAX_FOLDER_DEPTH - maxSubtreeDepth(folder.id, entries);
  const parentOptions = [
    { value: '', label: t('siteManagerDialog.noFolder') },
    ...(maxAllowedParentDepth > 0
      ? orderedFolderOptions(entries, {
          excludeFolderId: folder.id,
          maxAllowedDepth: maxAllowedParentDepth,
        }).map((option) => ({ value: option.id, label: option.label }))
      : []),
  ];

  return (
    <div className="bm-inspector-scroll">
      <div className="site-edit-form">
        <div className="site-field-group">
          <div className="settings-field">
            <label htmlFor={nameId}>{t('siteManagerDialog.folderInspector.nameLabel')}</label>
            <input
              ref={nameInputRef}
              id={nameId}
              type="text"
              autoComplete="off"
              aria-invalid={Boolean(error) || undefined}
              aria-describedby={error ? errorId : undefined}
              value={draft.name}
              onChange={(event) => onChange({ ...draft, name: event.target.value })}
            />
          </div>
          {error && (
            <p className="settings-hint settings-warning site-field-hint" id={errorId} role="alert">
              {error}
            </p>
          )}
          <div className="settings-field">
            <span>{t('siteManagerDialog.folderInspector.parentLabel')}</span>
            <SelectMenu
              label={t('siteManagerDialog.folderInspector.parentLabel')}
              value={draft.parentId ?? ''}
              onChange={(value) => onChange({ ...draft, parentId: value || null })}
              options={parentOptions}
              rootClassName="language-select site-folder-select"
              triggerClassName="language-select-trigger"
              dropdownClassName="language-select-dropdown site-folder-dropdown"
              valueClassName="language-select-value"
              caretClassName="language-select-caret"
            />
          </div>
          <div className="settings-field folder-summary-field">
            <span>{t('siteManagerDialog.folderInspector.summaryLabel')}</span>
            <span className="folder-summary-value">{summaryText}</span>
          </div>
        </div>

        <div className="folder-actions-row">
          <button
            type="button"
            className="btn"
            data-action="new-item-in-folder"
            disabled={saving}
            onClick={() => onCreateItemHere(folder.id)}
          >
            <Icon name="starPlus" size={14} />
            <span>
              {t(
                isLocalPathManager
                  ? 'siteManagerDialog.newLocalPathInFolder'
                  : 'siteManagerDialog.newBookmarkInFolder',
              )}
            </span>
          </button>
          <button
            type="button"
            className="btn"
            data-action="new-subfolder-in-folder"
            disabled={saving || !canSubfolder}
            data-tooltip={
              canSubfolder ? undefined : t('siteManagerDialog.folderInspector.maxDepthHint')
            }
            onClick={() => onCreateSubfolderHere(folder.id)}
          >
            <Icon name="folderPlus" size={14} />
            <span>{t('siteManagerDialog.newSubfolder')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
