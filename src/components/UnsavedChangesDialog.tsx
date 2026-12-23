import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import Modal from './Modal.tsx';

interface UnsavedChangesDialogProps {
  message: string;
  saveDisabled?: boolean;
  defaultFocus?: 'cancel' | 'save';
  onSave: () => void;
  onDiscard: () => void;
  onCancel: () => void;
}

export default function UnsavedChangesDialog({
  message,
  saveDisabled = false,
  defaultFocus = 'save',
  onSave,
  onDiscard,
  onCancel,
}: UnsavedChangesDialogProps) {
  const { t } = useTranslation();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  return (
    <Modal
      title={t('settings.unsavedChangesTitle')}
      onClose={onCancel}
      dismissOnBackdrop={false}
      className="modal-confirm"
      initialFocusRef={saveDisabled || defaultFocus === 'cancel' ? cancelRef : saveRef}
      footer={
        <>
          <button ref={cancelRef} type="button" className="btn" onClick={onCancel}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn" onClick={onDiscard}>
            {t('settings.discardChanges')}
          </button>
          <button
            ref={saveRef}
            type="button"
            className="btn btn-primary"
            onClick={onSave}
            disabled={saveDisabled}
          >
            {t('common.save')}
          </button>
        </>
      }
    >
      <p>{message}</p>
    </Modal>
  );
}
