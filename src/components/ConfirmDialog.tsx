import { reportAsyncFailure } from '../shared/asyncFailure.ts';
import { useId, useRef } from 'react';
import Modal, { ModalFooterActions } from './Modal.tsx';
import type { ReactNode } from 'react';

export type ConfirmDefaultFocus = 'confirm' | 'cancel';

interface ConfirmDialogProps {
  title: ReactNode;
  message: ReactNode;
  confirmLabel: ReactNode;
  cancelLabel?: ReactNode | undefined;
  danger?: boolean | undefined;
  defaultFocus?: ConfirmDefaultFocus | undefined;
  role?: 'dialog' | 'alertdialog' | undefined;
  showCloseButton?: boolean | undefined;
  children?: ReactNode | undefined;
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
  defaultFocus,
  role = 'alertdialog',
  showCloseButton = true,
  children,
  onConfirm,
  onClose,
  onCancel,
}: ConfirmDialogProps) {
  const descriptionId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const focusTarget = defaultFocus ?? (danger ? 'cancel' : 'confirm');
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
      initialFocusRef={focusTarget === 'cancel' ? cancelRef : confirmRef}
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
      {children}
    </Modal>
  );
}
