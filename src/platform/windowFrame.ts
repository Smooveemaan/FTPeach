import { APPEARANCE_TRANSITION_DURATION_MS } from '../shared/appearance.ts';
import { api } from './api/index.ts';
import { hostPlatform } from './os.ts';

/**
 * The native window frame: one owner for every color Windows paints outside
 * the client area.
 *
 * None of it is reachable from CSS. The window is frameless
 * (`decorations: false`), so what surrounds it -- the 1px border, the surface
 * a resize exposes before the webview repaints -- belongs to the compositor,
 * and only an IPC call can recolor it. That leaves two states to keep in
 * sync, and they arrive from opposite directions: the theme from settings,
 * and whether a dialog is open from whichever component mounted it. Holding
 * both here is what lets either change alone without the frame going stale,
 * the way `interfaceScale.ts` owns the write and the read of its one property.
 *
 * The colors themselves stay in palettes.css and are read back through
 * `resolveThemeColors`, so a token edit still reaches the frame.
 */

type Channels = [number, number, number];

/** tauri.conf.json's static backgroundColor and the dark --window-border
 * beside it: what the frame falls back to when a token cannot be read. */
const FALLBACK_BASE: Channels = [20, 19, 18];
const FALLBACK_BORDER: Channels = [41, 38, 34];

let preference = 'system';
let openDialogs = 0;
let scrimDimmed = false;
let scrimReleaseFrameId: number | null = null;
let lastPushedKey: string | null = null;
let displayedBorder: Channels | null = null;
let frameAnimationId: number | null = null;
let seededFromStartup = false;
let startupMatch: {
  preference: string;
  light: boolean;
  colorScheme: string;
  key: string;
} | null = null;

function frameKey(
  pref: string,
  light: boolean,
  colorScheme: string,
  background: Channels,
  border: Channels,
  panel: Channels,
): string {
  return `${pref}|${light}|${colorScheme}|${background.join(',')}|${border.join(',')}|${panel.join(',')}`;
}

function seedFromStartupIfNeeded(): void {
  if (seededFromStartup) return;
  seededFromStartup = true;
  const startup = typeof window !== 'undefined' ? window.__FTPEACH_INITIAL_APPEARANCE__ : undefined;
  if (!startup) return;
  if (startup.theme === 'light' || startup.theme === 'dark' || startup.theme === 'system') {
    preference = startup.theme;
  }
  if (
    lastPushedKey === null &&
    openDialogs === 0 &&
    startup.frameColors &&
    (startup.resolvedTheme === 'light' || startup.resolvedTheme === 'dark')
  ) {
    const light = startup.resolvedTheme === 'light';
    const { background, border, panel } = startup.frameColors;
    const key = frameKey(preference, light, startup.colorScheme, background, border, panel);
    displayedBorder = border;
    lastPushedKey = key;
    startupMatch = {
      preference,
      light,
      colorScheme: startup.colorScheme,
      key,
    };
  }
}

function cancelFrameAnimation(): void {
  if (frameAnimationId !== null) {
    window.cancelAnimationFrame(frameAnimationId);
    frameAnimationId = null;
  }
}

function cancelScrimRelease(): void {
  if (scrimReleaseFrameId !== null) {
    window.cancelAnimationFrame(scrimReleaseFrameId);
    scrimReleaseFrameId = null;
  }
}

function easeInOut(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
}

function lerpChannels(from: Channels, to: Channels, t: number): Channels {
  return [
    Math.round(from[0] + (to[0] - from[0]) * t),
    Math.round(from[1] + (to[1] - from[1]) * t),
    Math.round(from[2] + (to[2] - from[2]) * t),
  ];
}

function channelsEqual(a: Channels, b: Channels): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/**
 * Resolves the frame's CSS color tokens in one DOM batch against the theme
 * now on the document.
 *
 * The frame's colors have to cross into Rust as numbers, but restating them
 * as literals here would give each token a second definition no stylesheet
 * change could reach. A custom property reads back as authored (a hex string
 * today, a `color-mix()` tomorrow), so the values go through throwaway
 * elements appended together: one style recalc normalizes all three to rgb()
 * or color(srgb ...) channels.
 */
function resolveThemeColors(borderToken: string): {
  background: Channels;
  border: Channels;
  panel: Channels;
} {
  const createProbe = (value: string) => {
    const probe = document.createElement('span');
    probe.style.display = 'none';
    probe.style.color = value;
    return probe;
  };
  const baseProbe = createProbe('var(--bg-base)');
  const borderProbe = createProbe(borderToken);
  const panelProbe = createProbe('var(--bg-panel)');
  document.documentElement.append(baseProbe, borderProbe, panelProbe);
  const baseColor = getComputedStyle(baseProbe).color;
  const borderColor = getComputedStyle(borderProbe).color;
  const panelColor = getComputedStyle(panelProbe).color;
  baseProbe.remove();
  borderProbe.remove();
  panelProbe.remove();
  return {
    background: parseThemeColor(baseColor, FALLBACK_BASE),
    border: parseThemeColor(borderColor, FALLBACK_BORDER),
    panel: parseThemeColor(panelColor, FALLBACK_BASE),
  };
}

/** Parse browser-normalized RGB and sRGB independently of DOM and IPC. */
export function parseThemeColor(color: string, fallback: Channels): Channels {
  // color-mix(in srgb, ...) stays in color(srgb ...) form in the webview.
  // Its channels are normalized to 0..1 rather than RGB's 0..255.
  const srgb = color.match(
    /^color\(srgb\s+([+-]?[\d.eE+-]+)\s+([+-]?[\d.eE+-]+)\s+([+-]?[\d.eE+-]+)(?:\s*\/\s*([\d.]+))?\s*\)$/i,
  );
  const channels =
    srgb ??
    color.match(
      /^rgba?\(\s*([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i,
    );
  if (!channels || Number(channels[4] ?? 1) === 0) return fallback;
  const values = channels.slice(1, 4).map((value) => Number(value) * (srgb ? 255 : 1));
  if (!values.every(Number.isFinite)) return fallback;
  const channel = (index: number) => Math.min(255, Math.max(0, Math.round(values[index]!)));
  return [channel(0), channel(1), channel(2)];
}

function sendFrame(
  light: boolean,
  colorScheme: string,
  background: Channels,
  border: Channels,
  panel: Channels,
  borderOnly = false,
): void {
  const key = frameKey(preference, light, colorScheme, background, border, panel);
  if (key === lastPushedKey) return;
  lastPushedKey = key;
  displayedBorder = border;
  api.app.setWindowTheme(
    preference,
    {
      background,
      border,
      confirmation: {
        light,
        colorScheme,
        background: panel,
      },
    },
    borderOnly ? { borderOnly: true } : undefined,
  );
}

function push(allowTransition: boolean): void {
  // Outside Tauri there is no native frame to color: the visual-test renderer
  // and the component tests both mount this UI in a plain browser, where
  // `window.api` was never installed. Same guard, same reason, as the zoom
  // call in interfaceScale.ts.
  if (!('__TAURI_INTERNALS__' in window)) return;
  cancelFrameAnimation();
  const borderToken = scrimDimmed ? 'var(--window-border-dimmed)' : 'var(--window-border)';
  const light = document.documentElement.dataset.theme === 'light';
  const colorScheme = document.documentElement.dataset.colorScheme ?? 'peach';
  if (
    !scrimDimmed &&
    startupMatch !== null &&
    lastPushedKey === startupMatch.key &&
    preference === startupMatch.preference &&
    light === startupMatch.light &&
    colorScheme === startupMatch.colorScheme
  ) {
    return;
  }
  const { background, border, panel } = resolveThemeColors(borderToken);
  const fromBorder = displayedBorder;

  if (
    fromBorder === null ||
    !allowTransition ||
    hostPlatform() !== 'windows' ||
    !document.documentElement.hasAttribute('data-appearance-transitioning') ||
    channelsEqual(fromBorder, border)
  ) {
    sendFrame(light, colorScheme, background, border, panel);
    return;
  }

  // Commit the native theme, WebView2 background and confirmation palette once,
  // then step only the 1px DWM border along the same curve as the GPU fade.
  sendFrame(light, colorScheme, background, fromBorder, panel);
  const startTime = performance.now();
  const step = (now: number) => {
    const progress = Math.min(1, (now - startTime) / APPEARANCE_TRANSITION_DURATION_MS);
    const nextBorder =
      progress >= 1 ? border : lerpChannels(fromBorder, border, easeInOut(progress));
    sendFrame(light, colorScheme, background, nextBorder, panel, true);
    if (progress < 1) {
      frameAnimationId = window.requestAnimationFrame(step);
    } else {
      frameAnimationId = null;
    }
  };
  frameAnimationId = window.requestAnimationFrame(step);
}

/**
 * Called with the raw preference, not the theme it resolves to: 'system' has
 * to reach the native side as such, so the OS keeps choosing for the window
 * exactly as `prefers-color-scheme` keeps choosing for the CSS. The colors
 * are read off the document, which is already resolved either way.
 */
export function applyWindowTheme(themePreference: string): void {
  seedFromStartupIfNeeded();
  if (openDialogs === 0 && scrimReleaseFrameId !== null) {
    cancelScrimRelease();
    scrimDimmed = false;
  }
  preference = themePreference;
  push(true);
}

/**
 * Dims the frame for as long as a dialog is open, matching the scrim the
 * overlay paints over the app and `.title-bar::after` paints over the bar.
 * Returns the release, so a caller can pair it with the mount that took it;
 * dialogs stack, hence a depth rather than a flag.
 *
 * Releasing the last dialog waits one animation frame before restoring the
 * undimmed border, so back-to-back modals (e.g. ConfirmDialog -> VaultUnlock
 * or sequential prompts) keep the native window border dimmed continuously
 * without flashing bright between mounts.
 */
export function holdDialogScrim(): () => void {
  seedFromStartupIfNeeded();
  openDialogs += 1;
  cancelScrimRelease();
  if (!scrimDimmed) {
    scrimDimmed = true;
    push(false);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openDialogs = Math.max(0, openDialogs - 1);
    if (openDialogs === 0 && scrimDimmed) {
      if (typeof window.requestAnimationFrame === 'function') {
        cancelScrimRelease();
        scrimReleaseFrameId = window.requestAnimationFrame(() => {
          scrimReleaseFrameId = null;
          if (openDialogs === 0 && scrimDimmed) {
            scrimDimmed = false;
            push(false);
          }
        });
      } else {
        scrimDimmed = false;
        push(false);
      }
    }
  };
}
