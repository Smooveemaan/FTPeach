import { invoke } from '@tauri-apps/api/core';

/**
 * Interface scale: one owner for the write and the read.
 *
 * The scale reaches layout code as a CSS custom property, which is a global
 * channel like any other -- so the writer and every reader belong in the same
 * module. Splitting the reader into a second file (it lived in
 * `src/utils/readInterfaceScale.ts`) hid that they are one contract: the name
 * of the property appeared in two places that nothing tied together.
 */
export function clampInterfaceScale(percent: number): number {
  return Number.isNaN(percent) ? 1 : Math.min(1.5, Math.max(0.8, percent / 100));
}

export async function applyInterfaceScale(percent: number): Promise<void> {
  const scale = clampInterfaceScale(percent);
  document.documentElement.style.setProperty('--interface-scale', '1');
  document.documentElement.dataset.interfaceScale = String(Math.round(scale * 100));
  if ('__TAURI_INTERNALS__' in window) {
    await invoke('app_set_interface_scale', { scale });
  }
}

/**
 * The scale layout maths must divide by, defaulting to 1 whenever the property
 * is missing or unusable -- an unstyled test root, or a value CSS accepted but
 * `parseFloat` cannot use. Native WebView zoom keeps layout coordinates in CSS
 * pixels, so reading the inline property avoids forcing a style recalculation.
 */
export function getInterfaceScale(): number {
  const raw = document.documentElement.style.getPropertyValue('--interface-scale').trim();
  if (!raw || raw === '1') return 1;
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}
