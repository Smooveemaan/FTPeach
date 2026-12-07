const FOCUS_NAV_KEYS = new Set(['Tab', 'F6', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

function isTextInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target.isContentEditable
  );
}

// Browser focus-visible heuristics also react to Escape/Enter/Delete. Only
// explicit keyboard focus navigation should enable keyboard focus cues.
export function installKeyboardNavigation() {
  const root = document.documentElement;
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (!FOCUS_NAV_KEYS.has(event.key)) return;
    if (event.key !== 'Tab' && event.key !== 'F6' && isTextInputTarget(event.target)) return;
    root.setAttribute('data-keyboard-navigation', '');
  };
  const onPointerDown = () => root.removeAttribute('data-keyboard-navigation');

  onPointerDown();
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('pointerdown', onPointerDown, true);
  return () => {
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('pointerdown', onPointerDown, true);
    onPointerDown();
  };
}
