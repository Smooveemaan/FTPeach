import { useLayoutEffect, useId, useRef } from 'react';
import type { ReactNode, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { MODAL_OPEN_EVENT } from '../hooks/useDismissableOverlay.ts';
import { useTruncated } from '../hooks/useTruncated.ts';
import { holdDialogScrim } from '../platform/windowFrame.ts';
import Icon from './Icon.tsx';

// Matches `.modal-overlay { z-index: 300 }` in modal.css, leaving room below
// in-dialog popups (400) while ensuring stacked dialogs paint in open order
// regardless of their DOM order in AppDialogs.
const MODAL_BASE_Z_INDEX = 300;

// Every open Modal listens for Escape on the document, so a dialog stacked on
// top of another would otherwise close both. Only the most recently opened one
// reacts.
const openModals: object[] = [];

// The overlay of each open dialog, by its stack token.
const overlays = new Map<object, Element>();
let releaseBackground = () => {};

/**
 * Keeps the visual stacking order and inert background aligned with the open
 * dialog stack: every open overlay gets a `z-index` in open order, and
 * everything outside the topmost dialog's overlay becomes inert — unreachable
 * by Tab, clicks and screen readers — except the window's title bar, which
 * still moves, minimises and closes the window. Run whenever the stack changes:
 * dialogs mount and close in any order, and only the top one may be live.
 * Elements that were inert already are left as they were.
 */
function syncInertBackground() {
  releaseBackground();
  openModals.forEach((token, index) => {
    const layer = overlays.get(token);
    if (layer instanceof HTMLElement) {
      layer.style.zIndex = String(MODAL_BASE_Z_INDEX + index);
    }
  });
  const top = openModals.at(-1);
  const overlay = top && overlays.get(top);
  const held: Element[] = [];
  for (let node = overlay ?? null; node && node !== document.body; node = node.parentElement) {
    for (const sibling of Array.from(node.parentElement?.children ?? [])) {
      if (
        sibling === node ||
        sibling.classList.contains('title-bar') ||
        sibling.classList.contains('select-menu-portal') ||
        sibling.classList.contains('menu-portal') ||
        sibling.classList.contains('context-menu')
      ) {
        continue;
      }
      if (sibling.hasAttribute('inert')) continue;
      sibling.setAttribute('inert', '');
      held.push(sibling);
    }
  }
  releaseBackground = () => held.forEach((element) => element.removeAttribute('inert'));
}

/** Keeps the workspace inert behind a non-dialog blocking overlay (e.g. OS biometric prompt). */
export function useInertOverlay(overlayRef: RefObject<HTMLElement | null>, active: boolean): void {
  const stackToken = useRef({}).current;
  useLayoutEffect(() => {
    if (!active) return;
    const overlay = overlayRef.current;
    if (!overlay) return;
    openModals.push(stackToken);
    overlays.set(stackToken, overlay);
    syncInertBackground();
    return () => {
      const idx = openModals.indexOf(stackToken);
      if (idx !== -1) openModals.splice(idx, 1);
      overlays.delete(stackToken);
      syncInertBackground();
    };
  }, [active, overlayRef, stackToken]);
}

/** Whether `element` can take focus right now: rendered, visible, not inert. */
function isFocusableNow(element: HTMLElement): boolean {
  if (element.closest('[inert], [hidden]')) return false;
  // Not every DOM implements it (jsdom does not); WebView2 always does.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  return element.checkVisibility?.({ visibilityProperty: true }) ?? true;
}

interface ModalFooterActionsProps {
  onCancel: () => void;
  onConfirm?: () => void;
  confirmForm?: string;
  confirmLabel?: ReactNode;
  cancelLabel?: ReactNode;
  danger?: boolean;
  cancelDisabled?: boolean;
  confirmDisabled?: boolean;
  cancelRef?: RefObject<HTMLButtonElement | null>;
  confirmRef?: RefObject<HTMLButtonElement | null>;
}

export function ModalFooterActions({
  onCancel,
  onConfirm,
  confirmForm,
  confirmLabel,
  cancelLabel,
  danger = false,
  cancelDisabled = false,
  confirmDisabled = false,
  cancelRef,
  confirmRef,
}: ModalFooterActionsProps) {
  const { t } = useTranslation();
  return (
    <>
      <button
        ref={cancelRef}
        type="button"
        className="btn"
        onClick={onCancel}
        disabled={cancelDisabled}
      >
        {cancelLabel ?? t('common.cancel')}
      </button>
      <button
        ref={confirmRef}
        type={confirmForm ? 'submit' : 'button'}
        form={confirmForm}
        className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
        onClick={confirmForm ? undefined : onConfirm}
        disabled={confirmDisabled}
      >
        {confirmLabel ?? t('common.save')}
      </button>
    </>
  );
}

interface ModalProps {
  title?: ReactNode;
  role?: 'dialog' | 'alertdialog';
  ariaDescribedBy?: string | undefined;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
  headerActions?: ReactNode;
  showCloseButton?: boolean;
  closeDisabled?: boolean;
  dismissOnBackdrop?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
}

export default function Modal({
  title,
  role = 'dialog',
  ariaDescribedBy,
  onClose,
  children,
  footer,
  className,
  headerActions,
  showCloseButton = true,
  closeDisabled = false,
  dismissOnBackdrop = true,
  initialFocusRef,
}: ModalProps) {
  const { t } = useTranslation();
  const stackToken = useRef({}).current;

  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !e.defaultPrevented &&
        !closeDisabled &&
        openModals.at(-1) === stackToken
      ) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, closeDisabled, stackToken]);

  // The overlay scrims the app and .title-bar::after scrims the bar above it,
  // but the window border is outside the webview and no rule reaches it. Every
  // dialog in the app is this component, so holding the scrim for as long as
  // one is mounted covers all of them, nesting included.
  useLayoutEffect(() => holdDialogScrim(), []);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const [titleRef, titleTruncated] = useTruncated<HTMLSpanElement>([title]);
  const previouslyFocusedRef = useRef(document.activeElement);

  useLayoutEffect(() => {
    const previouslyFocused = previouslyFocusedRef.current;
    const focusableSelector =
      'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const getFocusable = () =>
      dialogRef.current
        ? Array.from(dialogRef.current.querySelectorAll<HTMLElement>(focusableSelector)).filter(
            isFocusableNow,
          )
        : [];
    document.dispatchEvent(new Event(MODAL_OPEN_EVENT));
    openModals.push(stackToken);
    const overlay = dialogRef.current?.parentElement;
    if (overlay) overlays.set(stackToken, overlay);
    syncInertBackground();

    const alreadyFocusedInside =
      dialogRef.current?.contains(document.activeElement) &&
      document.activeElement !== dialogRef.current;
    if (!alreadyFocusedInside) {
      // The header's close (X) button is first in DOM order, but autofocusing
      // it means Enter dismisses the dialog instead of reaching its actual
      // content/actions — skip it in favor of a caller-supplied target, or
      // the first real focusable in the body/footer.
      const preferred = initialFocusRef?.current;
      const first = getFocusable().find((el) => !el.classList.contains('modal-close'));
      (preferred || first || dialogRef.current)?.focus();
    }

    const onKeyDown = (e: KeyboardEvent) => {
      // Only the dialog on top owns Tab, as it owns Escape; the one under it
      // would otherwise pull focus back into itself.
      if (e.key !== 'Tab' || openModals.at(-1) !== stackToken) return;
      const focusable = getFocusable();
      if (focusable.length === 0) {
        e.preventDefault();
        dialogRef.current?.focus();
        return;
      }
      const firstEl = focusable[0];
      const lastEl = focusable[focusable.length - 1];
      // Focus left on the dialog itself, or somewhere outside it, re-enters
      // at the edge Tab is heading for.
      const active = document.activeElement;
      const outside = active === dialogRef.current || !dialogRef.current?.contains(active);
      if (e.shiftKey && (active === firstEl || outside)) {
        e.preventDefault();
        lastEl?.focus();
      } else if (!e.shiftKey && (active === lastEl || outside)) {
        e.preventDefault();
        firstEl?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const wasTop = openModals.at(-1) === stackToken;
      const index = openModals.indexOf(stackToken);
      if (index !== -1) openModals.splice(index, 1);
      overlays.delete(stackToken);
      syncInertBackground();
      if (!wasTop) return;
      if (
        previouslyFocused instanceof HTMLElement &&
        previouslyFocused !== document.body &&
        document.contains(previouslyFocused) &&
        isFocusableNow(previouslyFocused)
      ) {
        // Restoring focus to a bare icon button (e.g. a row's delete/rename
        // action) strands the user outside their list's own keyboard
        // navigation and leaves an isolated focus ring behind. Prefer the
        // row itself, which already participates in roving-tabindex nav.
        const row = previouslyFocused.closest<HTMLElement>(
          '[role="treeitem"], [role="listitem"][tabindex]',
        );
        (row || previouslyFocused).focus();
      } else if (overlays.size > 0) {
        const nextTop = openModals.at(-1);
        const nextOverlay = nextTop && overlays.get(nextTop);
        nextOverlay?.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]')?.focus();
      } else {
        // Opened from a menu that is gone now: focus left on <body> would let
        // Ctrl+A select the page's text, so it goes back to where work was.
        document.querySelector<HTMLElement>('[data-focus-home]')?.focus();
      }
    };
    // Mount-only by design: this is the dialog's focus trap, set up when the dialog
    // opens and torn down when it closes. `initialFocusRef` is read only to pick the
    // initial focus target at that moment; re-running on a later ref change would
    // yank focus away from wherever the user has since moved it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div
      className="modal-overlay"
      onMouseDown={(e) => {
        if (dismissOnBackdrop && e.target === e.currentTarget && !closeDisabled) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role={role}
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-describedby={ariaDescribedBy}
        tabIndex={-1}
        className={`modal ${className || ''}`}
      >
        <div className="modal-header">
          <div className="modal-header-left">
            {headerActions}
            <span
              ref={titleRef}
              className={`modal-title${titleTruncated ? ' truncated' : ''}`}
              id={titleId}
            >
              {title}
            </span>
          </div>
          {showCloseButton && (
            <button
              type="button"
              className="modal-close"
              aria-label={t('common.close')}
              onClick={onClose}
              disabled={closeDisabled}
            >
              <Icon name="windowClose" size={12} />
            </button>
          )}
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
}
