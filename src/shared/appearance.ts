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
export const APPEARANCE_TRANSITION_DURATION_MS = 140;
const FALLBACK_CLEANUP_MS = APPEARANCE_TRANSITION_DURATION_MS + 40;

type ActiveViewTransition = {
  finished?: Promise<unknown>;
  ready?: Promise<unknown>;
  updateCallbackDone?: Promise<unknown>;
  skipTransition?: () => void;
};

let appearanceGeneration = 0;
let activeTransition: ActiveViewTransition | null = null;
let fallbackTimerId: number | null = null;
let pendingAppearance: {
  theme: 'light' | 'dark';
  colorScheme: ColorScheme;
  afterApply: (() => void) | undefined;
} | null = null;

function clearFallbackTimer(): void {
  if (fallbackTimerId !== null) {
    window.clearTimeout(fallbackTimerId);
    fallbackTimerId = null;
  }
}

/** Unknown stored schemes keep the original appearance. */
export function normalizeColorScheme(value: unknown): ColorScheme {
  return COLOR_SCHEMES.find((scheme) => scheme === value) ?? 'peach';
}

/**
 * Applies the same CSS tokens to the main document and isolated confirmations.
 * Interactive and OS-driven switches use a GPU View Transition crossfade where
 * supported and fall back to a matching timed CSS color transition on older
 * macOS/Linux WebViews so every OS shares the same duration and curve.
 */
export function applyAppearance(
  theme: string,
  colorScheme: unknown,
  afterApply?: () => void,
  animate = true,
): void {
  const root = document.documentElement;
  const nextTheme: 'light' | 'dark' = theme === 'light' ? 'light' : 'dark';
  const nextColorScheme = normalizeColorScheme(colorScheme);
  const previousTheme = root.dataset.theme;
  const previousColorScheme = root.dataset.colorScheme;

  if (
    pendingAppearance === null &&
    previousTheme === nextTheme &&
    previousColorScheme === nextColorScheme
  ) {
    afterApply?.();
    return;
  }

  if (
    animate &&
    pendingAppearance !== null &&
    pendingAppearance.theme === nextTheme &&
    pendingAppearance.colorScheme === nextColorScheme
  ) {
    pendingAppearance.afterApply = afterApply;
    return;
  }

  const generation = ++appearanceGeneration;
  const commitTokens = (callback?: () => void) => {
    root.dataset.appearanceSwitching = '';
    try {
      root.dataset.theme = nextTheme;
      root.dataset.colorScheme = nextColorScheme;
      // Flush styles while transitions are paused so surfaces and controls
      // commit the new tokens together before the next paint or snapshot.
      void root.offsetWidth;
      callback?.();
    } finally {
      delete root.dataset.appearanceSwitching;
    }
  };

  const stopActiveTransition = () => {
    clearFallbackTimer();
    const previous = activeTransition;
    activeTransition = null;
    previous?.skipTransition?.();
  };

  const commitInstant = () => {
    pendingAppearance = null;
    stopActiveTransition();
    delete root.dataset.appearanceTransitioning;
    commitTokens(afterApply);
  };

  const isInitial = previousTheme === undefined || previousColorScheme === undefined;
  if (!animate || isInitial || prefersReducedMotion() || document.visibilityState === 'hidden') {
    commitInstant();
    return;
  }

  const startViewTransition =
    typeof document.startViewTransition === 'function'
      ? document.startViewTransition.bind(document)
      : null;

  stopActiveTransition();

  if (startViewTransition === null) {
    pendingAppearance = null;
    root.dataset.appearanceTransitioning = 'fallback';
    root.dataset.theme = nextTheme;
    root.dataset.colorScheme = nextColorScheme;
    afterApply?.();
    fallbackTimerId = window.setTimeout(() => {
      if (generation !== appearanceGeneration) return;
      fallbackTimerId = null;
      delete root.dataset.appearanceTransitioning;
    }, FALLBACK_CLEANUP_MS);
    return;
  }

  pendingAppearance = { theme: nextTheme, colorScheme: nextColorScheme, afterApply };
  root.dataset.appearanceTransitioning = '';

  let committed = false;
  const runCommit = () => {
    if (committed) return;
    committed = true;
    if (generation !== appearanceGeneration) return;
    const callback = pendingAppearance?.afterApply;
    pendingAppearance = null;
    commitTokens(callback);
  };

  let transition: ActiveViewTransition;
  try {
    transition = startViewTransition(runCommit);
  } catch {
    commitInstant();
    return;
  }

  activeTransition = transition;
  void Promise.resolve(transition.ready).catch(() => undefined);
  void Promise.resolve(transition.updateCallbackDone).catch(() => undefined);
  void Promise.resolve(transition.finished)
    .catch(() => undefined)
    .finally(() => {
      if (generation !== appearanceGeneration) return;
      if (!committed) runCommit();
      activeTransition = null;
      delete root.dataset.appearanceTransitioning;
    });
}
