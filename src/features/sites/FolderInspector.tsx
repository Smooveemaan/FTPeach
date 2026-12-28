import { useEffect, useId, useRef } from 'react';
import SelectMenu from '../../components/SelectMenu.tsx';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import type { Translate } from '../../shared/translate.ts';
import type { SiteDeleteTarget } from './useSiteManagerDialogState.ts';
import {
  canCreateSubfolder,
  folderBranchStats,
  formatBranchSummary,
  MAX_FOLDER_DEPTH,
  maxSubtreeDepth,
  orderedFolderOptions,
} from './siteManagerModel.ts';

export interface FolderDraft {
  name: string;
  parentId: string | null;
}

interface FolderInspectorProps {
  formId?: string | undefined;
  onSubmit?: (() => void) | undefined;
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
  onRequestDelete?: ((target: SiteDeleteTarget) => void) | undefined;
  t: Translate;
}

export default function FolderInspector({
  formId,
  onSubmit,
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
  onRequestDelete,
  t,
}: FolderInspectorProps) {
  const idPrefix = useId();
  const nameId = `${idPrefix}-folder-name`;
  const parentId = `${idPrefix}-folder-parent`;
  const parentLabelId = `${idPrefix}-folder-parent-label`;
  const errorId = `${idPrefix}-folder-error`;
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (focusErrorSeq) nameInputRef.current?.focus();
  }, [focusErrorSeq]);

  const stats = folderBranchStats(folder.id, entries);
  const canSubfolder = canCreateSubfolder(folder.id, entriesById);
  const summaryText = formatBranchSummary(
    stats.subfolders,
    stats.totalItems,
    isLocalPathManager,
    t,
  );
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
      <form
        id={formId}
        className="site-edit-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit?.();
        }}
      >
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
            <label id={parentLabelId} htmlFor={parentId}>
              {t('siteManagerDialog.folderInspector.parentLabel')}
            </label>
            <SelectMenu
              id={parentId}
              labelledBy={parentLabelId}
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
          <div className="settings-field folder-actions-field">
            <span aria-hidden="true" />
            <div className="folder-actions-row">
              <button
                type="button"
                className="btn"
                data-action="new-item-in-folder"
                disabled={saving}
                onClick={() => onCreateItemHere(folder.id)}
              >
                {t(
                  isLocalPathManager
                    ? 'siteManagerDialog.newLocalPathInFolder'
                    : 'siteManagerDialog.newBookmarkInFolder',
                )}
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
                {t('siteManagerDialog.newSubfolder')}
              </button>
              {onRequestDelete && (
                <button
                  type="button"
                  className="btn btn-danger-reveal"
                  data-action="delete-folder"
                  disabled={saving}
                  onClick={() =>
                    onRequestDelete({ kind: 'folder', id: folder.id, name: folder.name })
                  }
                >
                  {t('paneMenu.delete')}
                </button>
              )}
            </div>
          </div>
        </div>
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
    </div>
  );
}
