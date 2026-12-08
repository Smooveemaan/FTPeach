import { prefersReducedMotion } from './reducedMotion.ts';

/** Default first, then neutral shades and warm hues through greens, blues and violet to rose. */
export const COLOR_SCHEMES = [
  'peach',
  'black',
  'gray',
  'graphite',
  'linen',
  'sand',
  'amber',
  'leaves',
  'forest',
  'emerald',
  'solarized',
  'nord',
  'storm',
  'ocean',
  'midnight',
  'catppuccin',
  'dracula',
  'plum',
  'ruby',
  'rose',
] as const;
export type ColorScheme = (typeof COLOR_SCHEMES)[number];

/** Shared duration (ms) matching --appearance-transition-duration in foundation.css. */
export const APPEARANCE_TRANSITION_DURATION_MS = 400;

/** Palette color tokens registered via CSS.registerProperty so body interpolates them on one clock. */
const APPEARANCE_COLOR_TOKENS = [
  '--bg-base',
  '--bg-panel',
  '--bg-panel-alt',
  '--bg-raised',
  '--border',
  '--border-soft',
  '--window-border',
  '--text-primary',
  '--text-secondary',
  '--text-faint',
  '--accent-primary',
  '--accent-primary-hover',
  '--accent-primary-active',
  '--accent-primary-dim',
  '--accent-primary-border',
  '--accent-fill',
  '--accent-fill-text',
  '--accent-amber',
  '--accent-amber-dim',
  '--accent-red',
  '--accent-red-dim',
  '--accent-green',
  '--accent-green-dim',
  '--btn-fill',
  '--btn-fill-text',
  '--file-spreadsheet',
  '--file-archive',
  '--file-text',
  '--file-audio',
  '--file-code',
  '--file-video',
  '--file-image',
  '--site-yellow',
  '--site-lime',
  '--site-cyan',
  '--site-indigo',
  '--site-rose',
  '--site-wine',
  '--site-brown',
  '--site-olive',
  '--site-emerald',
  '--site-orange',
  '--site-sky',
  '--site-lavender',
  '--site-magenta',
  '--site-copper',
  '--site-slate',
  '--log-command',
  '--log-response',
  '--log-error',
  '--status-active',
  '--status-success',
  '--status-warning',
  '--status-cancelling',
  '--status-error',
  '--status-neutral',
  '--status-active-fill',
  '--status-success-fill',
  '--status-warning-fill',
  '--status-cancelling-fill',
  '--status-error-fill',
  '--status-neutral-fill',
  '--status-active-dim',
  '--status-success-dim',
  '--status-warning-dim',
  '--status-cancelling-dim',
  '--status-error-dim',
  '--status-neutral-dim',
] as const;

const APPEARANCE_COLOR_TOKEN_SET: ReadonlySet<string> = new Set(APPEARANCE_COLOR_TOKENS);
const APPEARANCE_TRANSITION_PROPERTIES = APPEARANCE_COLOR_TOKENS.join(', ');
const APPEARANCE_TRANSITION_CLEANUP_MS = APPEARANCE_TRANSITION_DURATION_MS + 60;

let colorPropertiesRegistered = false;
let appearanceGeneration = 0;
let cancelPendingListeners: (() => void) | null = null;

function ensureColorPropertiesRegistered(root: HTMLElement, body: HTMLElement): boolean {
  if (typeof CSS === 'undefined' || typeof CSS.registerProperty !== 'function') {
    return false;
  }
  const needsInitialFlush = !colorPropertiesRegistered;
  if (!colorPropertiesRegistered) {
    for (const name of APPEARANCE_COLOR_TOKENS) {
      try {
        CSS.registerProperty({
          name,
          syntax: '<color>',
          inherits: true,
          initialValue: 'transparent',
        });
      } catch {
        // Already registered (for example across HMR reloads).
      }
    }
    colorPropertiesRegistered = true;
  }
  if (root.style.getPropertyValue('--appearance-transition-properties') === '') {
    root.style.setProperty('--appearance-transition-properties', APPEARANCE_TRANSITION_PROPERTIES);
  }
  if (needsInitialFlush) {
    // Commit concrete <color> before-change values on body before the first animated switch.
    void body.offsetWidth;
  }
  return true;
}

function hasRunningAppearanceTransition(body: HTMLElement): boolean {
  if (typeof body.getAnimations !== 'function') return false;
  return body.getAnimations().some((animation) => {
    if (animation.playState !== 'running') return false;
    if (!('transitionProperty' in animation)) return false;
    return APPEARANCE_COLOR_TOKEN_SET.has(String(animation.transitionProperty));
  });
}

function detachTransitionListeners(): void {
  cancelPendingListeners?.();
  cancelPendingListeners = null;
}

/** Unknown stored schemes keep the original appearance. */
export function normalizeColorScheme(value: unknown): ColorScheme {
  return COLOR_SCHEMES.find((scheme) => scheme === value) ?? 'peach';
}

/**
 * Applies the same CSS tokens to the main document and isolated confirmations.
 * Interactive and OS-driven switches animate registered palette <color> tokens
 * together on body while keeping the live DOM and pointer hit-testing active.
 */
export function applyAppearance(
  theme: string,
  colorScheme: unknown,
  afterApply?: () => void,
  animate = true,
): void {
  const root = document.documentElement;
  const body = document.body;
  const nextTheme = theme === 'light' ? 'light' : 'dark';
  const nextColorScheme = normalizeColorScheme(colorScheme);
  const previousTheme = root.dataset.theme;
  const previousColorScheme = root.dataset.colorScheme;
  const generation = ++appearanceGeneration;

  if (previousTheme === nextTheme && previousColorScheme === nextColorScheme) {
    afterApply?.();
    return;
  }

  const commitInstant = () => {
    detachTransitionListeners();
    delete root.dataset.appearanceTransitioning;
    root.dataset.appearanceSwitching = '';
    try {
      root.dataset.theme = nextTheme;
      root.dataset.colorScheme = nextColorScheme;
      // Flush styles while transitions are paused so surfaces and controls
      // commit the new tokens together on the next paint.
      void root.offsetWidth;
      afterApply?.();
    } finally {
      delete root.dataset.appearanceSwitching;
    }
  };

  const isInitial = previousTheme === undefined || previousColorScheme === undefined;
  if (
    !animate ||
    isInitial ||
    prefersReducedMotion() ||
    document.visibilityState === 'hidden' ||
    !ensureColorPropertiesRegistered(root, body)
  ) {
    commitInstant();
    return;
  }

  detachTransitionListeners();
  root.dataset.appearanceTransitioning = '';
  root.dataset.theme = nextTheme;
  root.dataset.colorScheme = nextColorScheme;
  afterApply?.();

  const finish = () => {
    if (generation !== appearanceGeneration) return;
    detachTransitionListeners();
    delete root.dataset.appearanceTransitioning;
  };

  const onTransitionEnd = (event: TransitionEvent) => {
    if (event.target !== body) return;
    if (!APPEARANCE_COLOR_TOKEN_SET.has(event.propertyName)) return;
    if (hasRunningAppearanceTransition(body)) return;
    finish();
  };

  body.addEventListener('transitionend', onTransitionEnd);
  body.addEventListener('transitioncancel', onTransitionEnd);
  const timeoutId = window.setTimeout(finish, APPEARANCE_TRANSITION_CLEANUP_MS);
  cancelPendingListeners = () => {
    body.removeEventListener('transitionend', onTransitionEnd);
    body.removeEventListener('transitioncancel', onTransitionEnd);
    window.clearTimeout(timeoutId);
  };
}
