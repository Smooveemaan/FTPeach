import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import type { MenuBarEntry } from '../components/MenuBar.tsx';
import type { MenuItem } from '../components/MenuItems.tsx';
import { api } from '../platform/api/index.ts';
import type { AppMenuItemPayload, AppMenuModel } from '../platform/api/appMenu.ts';
import { hostPlatform } from '../platform/os.ts';
import { NATIVE_MENU_MAX_LABEL_CHARS, truncateMenuLabel } from '../features/sites/index.ts';

const NATIVE_MENU_MAX_ID_CHARS = 200;

const KEY_NAME_MAP: Record<string, string> = {
  ',': 'Comma',
  '.': 'Period',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '/': 'Slash',
  '\\': 'Backslash',
  '=': 'Equal',
  '+': 'Equal',
  '-': 'Minus',
  'Num+': 'NumpadAdd',
  'Num-': 'NumpadSubtract',
  Num0: 'Numpad0',
  Return: 'Enter',
  '⌫': 'Backspace',
  '←': 'ArrowLeft',
  '→': 'ArrowRight',
  '↑': 'ArrowUp',
  '↓': 'ArrowDown',
};

export function macDisplayToMuda(shortcut?: string): string | undefined {
  if (!shortcut || typeof shortcut !== 'string') return undefined;
  if (!/[⌃⌥⇧⌘]/.test(shortcut) && shortcut.includes('+')) return shortcut;

  const mods: string[] = [];
  if (shortcut.includes('⌘')) mods.push('Cmd');
  if (shortcut.includes('⌃')) mods.push('Ctrl');
  if (shortcut.includes('⌥')) mods.push('Alt');
  if (shortcut.includes('⇧')) mods.push('Shift');

  const rawKey = shortcut.replace(/[⌃⌥⇧⌘]/g, '').trim();
  if (!rawKey) return undefined;
  const key = KEY_NAME_MAP[rawKey] ?? rawKey;

  return [...mods, key].join('+');
}

function toItemLabel(label: ReactNode): string | undefined {
  if (typeof label === 'string') return truncateMenuLabel(label, NATIVE_MENU_MAX_LABEL_CHARS);
  if (typeof label === 'number') return String(label);
  return undefined;
}

function toTopLabel(label: ReactNode): string {
  if (typeof label === 'string') return truncateMenuLabel(label, NATIVE_MENU_MAX_LABEL_CHARS);
  if (typeof label === 'number') return String(label);
  return '';
}

const TOP_MENU_IDS = ['file', 'edit', 'view', 'transfer', 'bookmarks', 'help'] as const;

export function buildNativeAppMenuModel(
  menus: readonly MenuBarEntry[],
  modalOpen: boolean,
): { model: AppMenuModel; callbacks: Map<string, () => void> } {
  const callbacks = new Map<string, () => void>();
  let idCounter = 0;

  const convertItem = (item: MenuItem): AppMenuItemPayload => {
    if (item.separator) {
      return { separator: true };
    }
    const rawId = item.id ?? `item_${idCounter++}`;
    const id = [...rawId].length <= NATIVE_MENU_MAX_ID_CHARS ? rawId : `item_${idCounter++}`;
    if (item.onClick) {
      callbacks.set(id, item.onClick);
    }
    const label = toItemLabel(item.label);
    const shortcut = macDisplayToMuda(item.shortcut);
    const children = item.submenu ? item.submenu.map(convertItem) : undefined;
    const disabled = id === 'quit' ? item.disabled : item.disabled || modalOpen || undefined;

    return {
      id: `app-menu:${id}`,
      label,
      disabled,
      checked: item.checked,
      shortcut,
      children,
    };
  };

  const model: AppMenuModel = {
    menus: menus.map((entry, index) => ({
      id: entry.id ?? TOP_MENU_IDS[index] ?? `menu_${index}`,
      label: toTopLabel(entry.label),
      items: entry.items.map(convertItem),
    })),
  };

  return { model, callbacks };
}

export function dispatchNativeAppMenuAction(
  actionId: string,
  options: {
    modalOpen: boolean;
    callbacks: ReadonlyMap<string, () => void>;
    onAbout?: (() => void) | undefined;
  },
): void {
  if (options.modalOpen && actionId !== 'quit') return;
  if (actionId === 'about') {
    options.onAbout?.();
    return;
  }
  options.callbacks.get(actionId)?.();
}

export function useNativeAppMenu(
  menus: readonly MenuBarEntry[],
  onAbout?: () => void,
  modalOpen = false,
): void {
  const callbacksRef = useRef<Map<string, () => void>>(new Map());
  const onAboutRef = useRef(onAbout);
  onAboutRef.current = onAbout;
  const modalOpenRef = useRef(modalOpen);
  modalOpenRef.current = modalOpen;

  // Listen to actions from macOS menu bar
  useEffect(() => {
    if (hostPlatform() !== 'macos') return;
    return api.appMenu.onAction((actionId: string) => {
      dispatchNativeAppMenuAction(actionId, {
        modalOpen: modalOpenRef.current,
        callbacks: callbacksRef.current,
        onAbout: onAboutRef.current,
      });
    });
  }, []);

  // Update menu model on native menu bar
  useEffect(() => {
    if (hostPlatform() !== 'macos') return;

    const { model, callbacks } = buildNativeAppMenuModel(menus, modalOpen);
    callbacksRef.current = callbacks;
    void api.appMenu.setModel(model);
  }, [menus, modalOpen]);
}
