import type { RefObject } from 'react';
import { useEffect } from 'react';

export const MODAL_OPEN_EVENT = 'ftpeach:modal-open';

interface DismissableOverlayOptions {
  open: boolean;
  rootRef: RefObject<HTMLElement | null>;
  portalRef?: RefObject<HTMLElement | null>;
  onDismiss: () => void;
  restoreFocusRef?: RefObject<Element | null>;
}

export default function useDismissableOverlay({
  open,
  rootRef,
  portalRef,
  onDismiss,
  restoreFocusRef,
}: DismissableOverlayOptions): void {
  useEffect(() => {
    if (!open) return undefined;
    const dismissOutside = (event: MouseEvent) => {
      const target = event.target;
      if (
        !(target instanceof Node) ||
        rootRef.current?.contains(target) ||
        portalRef?.current?.contains(target)
      ) {
        return;
      }
      // Clicking a <label htmlFor> associated with the trigger forwards a click to
      // the trigger; let that click toggle the overlay instead of closing on mousedown
      // and immediately reopening on click.
      const restoreTarget = restoreFocusRef?.current;
      if (
        restoreTarget instanceof HTMLButtonElement &&
        Array.from(restoreTarget.labels).some((labelEl) => labelEl.contains(target))
      ) {
        return;
      }
      onDismiss();
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onDismiss();
      const restoreTarget = restoreFocusRef?.current;
      if (restoreTarget instanceof HTMLElement && document.contains(restoreTarget)) {
        restoreTarget.focus();
      }
    };
    document.addEventListener('mousedown', dismissOutside);
    document.addEventListener('keydown', dismissOnEscape, true);
    document.addEventListener(MODAL_OPEN_EVENT, onDismiss);
    return () => {
      document.removeEventListener('mousedown', dismissOutside);
      document.removeEventListener('keydown', dismissOnEscape, true);
      document.removeEventListener(MODAL_OPEN_EVENT, onDismiss);
    };
  }, [onDismiss, open, portalRef, restoreFocusRef, rootRef]);
}
