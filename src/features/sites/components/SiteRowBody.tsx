import { useRef } from 'react';
import Icon from '../../../components/Icon.tsx';
import type { IconName } from '../../../components/Icon.tsx';
import TruncatedText from '../../../components/TruncatedText.tsx';
import type { ManagedSite } from '../../../shared/siteContracts.ts';
import type { Translate } from '../../../shared/translate.ts';
import type { SiteDeleteTarget } from '../useSiteManagerDialogState.ts';

interface RowRenameInputProps {
  label: string;
  placeholder?: string | undefined;
  value: string;
  onChange: (name: string) => void;
  onCommit: () => void | Promise<void>;
  onCancel: () => void;
}

/** Renames a row in place: Enter or leaving the field saves, Escape cancels. */
export function RowRenameInput({
  label,
  placeholder,
  value,
  onChange,
  onCommit,
  onCancel,
}: RowRenameInputProps) {
  const committingRef = useRef(false);
  const cancelledRef = useRef(false);
  const runCommit = () => {
    if (committingRef.current || cancelledRef.current) return;
    committingRef.current = true;
    void Promise.resolve(onCommit()).finally(() => {
      committingRef.current = false;
    });
  };
  return (
    <input
      type="text"
      autoFocus
      autoComplete="off"
      className="folder-name-input"
      placeholder={placeholder}
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onBlur={runCommit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          runCommit();
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          cancelledRef.current = true;
          onCancel();
        }
      }}
    />
  );
}

interface SiteRowBodyProps {
  site: ManagedSite;
  /** Shown only during search when the match came from host/user/path outside the name. */
  matchDetail?: string | undefined;
  isRenaming: boolean;
  renameName: string;
  onRenameNameChange: (name: string) => void;
  onCommitRename: () => void | Promise<void>;
  onCancelRename: () => void;
  onConnect: (site: ManagedSite) => void;
  onDuplicate: (site: ManagedSite) => void;
  onRequestDelete: (target: SiteDeleteTarget) => void;
  t: Translate;
}

/** Hover-revealed delete action for a folder row. */
export function FolderRowActions({
  folder,
  onRequestDelete,
  t,
}: {
  folder: ManagedSite;
  onRequestDelete: (target: SiteDeleteTarget) => void;
  t: Translate;
}) {
  return (
    <span className="bm-row-actions">
      <button
        type="button"
        tabIndex={-1}
        className="btn btn-ghost btn-icon site-manage-row-btn site-manage-row-delete"
        data-action="delete-folder"
        aria-label={t('paneMenu.delete')}
        data-tooltip={t('paneMenu.delete')}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onRequestDelete({ kind: 'folder', id: folder.id, name: folder.name });
        }}
      >
        <Icon name="trash" size={13} />
      </button>
    </span>
  );
}

/** Folder chevron, icon and name shared by search rows and drag overlays. */
export function FolderRowBody({
  name,
  hasChildren = true,
  expanded,
}: {
  name: string;
  hasChildren?: boolean;
  expanded?: boolean | undefined;
}) {
  return (
    <>
      <span
        className={`site-manage-chevron${hasChildren ? '' : ' is-empty'}`}
        aria-hidden="true"
        data-expanded={expanded ? 'true' : undefined}
      >
        <Icon name="chevronRight" size={12} />
      </span>
      <span className="bm-row-icon" aria-hidden="true">
        <Icon name="folder" size={14} />
      </span>
      <div className="site-info">
        <TruncatedText as="div" className="site-name">
          <bdi>{name}</bdi>
        </TruncatedText>
      </div>
    </>
  );
}

/** Single-line bookmark/local-path row body with hover-revealed duplicate and delete actions. */
export function SiteRowBody({
  site,
  matchDetail,
  isRenaming,
  renameName,
  onRenameNameChange,
  onCommitRename,
  onCancelRename,
  onConnect,
  onDuplicate,
  onRequestDelete,
  t,
}: SiteRowBodyProps) {
  const connectLabel = t(
    site.kind === 'local' ? 'common.open' : 'connectionBar.connectTooltip.connect',
  );
  return (
    <>
      <span className="bm-row-icon" aria-hidden="true">
        <Icon
          name={(site.icon || 'bookmark') as IconName}
          size={14}
          color={site.color || undefined}
        />
      </span>
      {isRenaming ? (
        <RowRenameInput
          label={t('filePane.rename')}
          value={renameName}
          onChange={onRenameNameChange}
          onCommit={onCommitRename}
          onCancel={onCancelRename}
        />
      ) : (
        <>
          <div className="site-info">
            <TruncatedText as="div" className="site-name">
              <bdi>{site.name}</bdi>
            </TruncatedText>
            {matchDetail && (
              <TruncatedText as="div" className="site-search-parent">
                <bdi>{matchDetail}</bdi>
              </TruncatedText>
            )}
          </div>
          <span className="bm-row-actions">
            <button
              type="button"
              tabIndex={-1}
              className="btn btn-ghost btn-icon site-manage-row-btn"
              data-action="connect-item"
              aria-label={connectLabel}
              data-tooltip={connectLabel}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onConnect(site);
              }}
            >
              <Icon name={site.kind === 'local' ? 'externalLink' : 'power'} size={13} />
            </button>
            <button
              type="button"
              tabIndex={-1}
              className="btn btn-ghost btn-icon site-manage-row-btn"
              data-action="duplicate-item"
              aria-label={t('siteManagerDialog.duplicate')}
              data-tooltip={t('siteManagerDialog.duplicate')}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onDuplicate(site);
              }}
            >
              <Icon name="copy" size={13} />
            </button>
            <button
              type="button"
              tabIndex={-1}
              className="btn btn-ghost btn-icon site-manage-row-btn site-manage-row-delete"
              data-action="delete-item"
              aria-label={t('paneMenu.delete')}
              data-tooltip={t('paneMenu.delete')}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onRequestDelete({ kind: 'site', id: site.id, name: site.name });
              }}
            >
              <Icon name="trash" size={13} />
            </button>
          </span>
        </>
      )}
    </>
  );
}
