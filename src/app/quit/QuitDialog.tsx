import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import Modal from '../../components/Modal.tsx';

interface QuitDialogProps {
  count: number;
  pausedCount?: number;
  unsyncedEdits?: number;
  onQuitNow: () => void;
  onQuitWhenIdle: () => void;
  onCancel: () => void;
}

/** Asks what quitting does to running/paused transfers or unsynced edits. */
export default function QuitDialog({
  count,
  pausedCount = 0,
  unsyncedEdits = 0,
  onQuitNow,
  onQuitWhenIdle,
  onCancel,
}: QuitDialogProps) {
  const { t } = useTranslation();
  // Focus starts on the choice that loses nothing: "Quit when transfers finish"
  // only when nothing paused or edited would be lost; otherwise Cancel / Go back.
  const focusWait = count > 0 && pausedCount === 0 && unsyncedEdits === 0;
  const cancelRef = useRef<HTMLButtonElement>(null);
  const waitRef = useRef<HTMLButtonElement>(null);
  // If the "Quit when transfers finish" button unmounts while focused (e.g.
  // active transfers were paused while this dialog stayed open), restore focus
  // to the safe Cancel/Go back button instead of losing it to document.body.
  useEffect(() => {
    if (count === 0 && (!document.activeElement || document.activeElement === document.body)) {
      cancelRef.current?.focus();
    }
  }, [count]);
  return (
    <Modal
      title={t('quitDialog.title')}
      onClose={onCancel}
      dismissOnBackdrop={false}
      className="modal-confirm"
      initialFocusRef={focusWait ? waitRef : cancelRef}
      footer={
        <>
          <button ref={cancelRef} type="button" className="btn" onClick={onCancel}>
            {t(unsyncedEdits > 0 ? 'quitDialog.return' : 'common.cancel')}
          </button>
          <button type="button" className="btn btn-danger" onClick={onQuitNow}>
            {t(unsyncedEdits > 0 ? 'quitDialog.preserveAndQuit' : 'quitDialog.quitNow')}
          </button>
          {count > 0 && (
            <button
              ref={waitRef}
              type="button"
              className="btn btn-primary"
              onClick={onQuitWhenIdle}
            >
              {t('quitDialog.quitWhenDone')}
            </button>
          )}
        </>
      }
    >
      {count > 0 && <p>{t('quitDialog.message', { count })}</p>}
      {pausedCount > 0 && (
        <p>
          {t(count > 0 ? 'quitDialog.pausedTransfersWithActive' : 'quitDialog.pausedTransfers', {
            count: pausedCount,
          })}
        </p>
      )}
      {unsyncedEdits > 0 && <p>{t('quitDialog.unsyncedEdits', { count: unsyncedEdits })}</p>}
    </Modal>
  );
}
