import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Modal from './Modal.tsx';
import { isolate } from '../shared/bidi.ts';
import type {
  NameConflictAction,
  NameConflictDecision,
  NameConflictKind,
} from '../shared/paneContracts.ts';

interface NameConflictDialogProps {
  name: string;
  remaining: number;
  kind?: NameConflictKind;
  allowMerge?: boolean;
  remainingIncludesFolders?: boolean;
  onDecision: (decision: NameConflictDecision) => void;
  onClose: () => void;
}

export default function NameConflictDialog({
  name,
  remaining,
  kind = 'file',
  allowMerge = true,
  remainingIncludesFolders = false,
  onDecision,
  onClose,
}: NameConflictDialogProps) {
  const { t } = useTranslation();
  const descriptionId = useId();
  const [applyToAll, setApplyToAll] = useState(false);
  const skipRef = useRef<HTMLButtonElement>(null);
  const isFolder = kind === 'folder';
  const canMerge = isFolder && allowMerge;
  const decide = (action: NameConflictAction) => {
    onDecision({ action, applyToAll });
  };

  return (
    <Modal
      title={t(isFolder ? 'confirm.mergeFolderTitle' : 'confirm.nameConflictTitle')}
      // Folder prompts keep alertdialog while file prompts keep dialog for ARIA/E2E consistency.
      role={isFolder ? 'alertdialog' : 'dialog'}
      ariaDescribedBy={descriptionId}
      onClose={onClose}
      dismissOnBackdrop={false}
      className={canMerge ? 'modal-confirm modal-confirm-folder' : 'modal-confirm'}
      initialFocusRef={skipRef}
      footer={
        <>
          <button ref={skipRef} type="button" className="btn" onClick={() => decide('skip')}>
            {t('confirm.skipLabel')}
          </button>
          <button type="button" className="btn" onClick={() => decide('copy')}>
            {t('confirm.createCopyLabel')}
          </button>
          {canMerge && (
            <button type="button" className="btn" onClick={() => decide('mergeSkip')}>
              {t('confirm.mergeSkipLabel')}
            </button>
          )}
          {(!isFolder || canMerge) && (
            <button type="button" className="btn btn-danger" onClick={() => decide('overwrite')}>
              {t(isFolder ? 'confirm.mergeLabel' : 'confirm.overwriteLabel')}
            </button>
          )}
        </>
      }
    >
      <p id={descriptionId}>
        {t(
          isFolder
            ? canMerge
              ? 'confirm.mergeFolder'
              : 'confirm.folderExistsNoMerge'
            : 'confirm.overwriteSingleExists',
          {
            name: isolate(name),
          },
        )}
      </p>
      {remaining > 0 && (
        <label className="secure-toggle name-conflict-apply-all">
          <input
            type="checkbox"
            checked={applyToAll}
            onChange={(event) => setApplyToAll(event.target.checked)}
          />
          <span>
            {t(
              remainingIncludesFolders
                ? 'confirm.applyToAllRemainingWithFolders'
                : 'confirm.applyToAllRemaining',
            )}
          </span>
        </label>
      )}
    </Modal>
  );
}
