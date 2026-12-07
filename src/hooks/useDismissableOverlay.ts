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
      if (
        event.target instanceof Node &&
        !rootRef.current?.contains(event.target) &&
        !portalRef?.current?.contains(event.target)
      ) {
        onDismiss();
      }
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
