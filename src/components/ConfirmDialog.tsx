import { reportAsyncFailure } from '../shared/asyncFailure.ts';
import { useId, useRef } from 'react';
import Modal, { ModalFooterActions } from './Modal.tsx';
import type { ReactNode } from 'react';

interface ConfirmDialogProps {
  title: ReactNode;
  message: ReactNode;
  confirmLabel: ReactNode;
  cancelLabel?: ReactNode | undefined;
  danger?: boolean | undefined;
  role?: 'dialog' | 'alertdialog' | undefined;
  showCloseButton?: boolean | undefined;
  onConfirm: () => unknown;
  onClose: () => void;
  onCancel?: (() => unknown) | undefined;
}

export default function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  danger = true,
  role = 'alertdialog',
  showCloseButton = true,
  onConfirm,
  onClose,
  onCancel,
}: ConfirmDialogProps) {
  const descriptionId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const handleCancel = () => {
    onCancel?.();
    onClose();
  };
  const handleConfirm = () => {
    onClose();
    Promise.resolve(onConfirm()).catch(reportAsyncFailure);
  };

  return (
    <Modal
      title={title}
      role={role}
      ariaDescribedBy={descriptionId}
      showCloseButton={showCloseButton}
      onClose={handleCancel}
      dismissOnBackdrop={false}
      className="modal-confirm"
      initialFocusRef={danger ? cancelRef : confirmRef}
      footer={
        <ModalFooterActions
          onCancel={handleCancel}
          onConfirm={handleConfirm}
          confirmLabel={confirmLabel}
          cancelLabel={cancelLabel}
          danger={danger}
          cancelRef={cancelRef}
          confirmRef={confirmRef}
        />
      }
    >
      <p id={descriptionId}>{message}</p>
    </Modal>
  );
}
