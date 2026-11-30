import { useEffect, useRef } from 'react';
import type { MenuBarEntry } from '../components/MenuBar.tsx';
import { api } from '../platform/api/index.ts';
import { hostPlatform } from '../platform/os.ts';
import {
  consumeWheelZoomEvent,
  createWheelZoomState,
  stepFileListScale,
  stepTerminalFontSize,
} from '../shared/contentZoom.ts';
import type { ApplicationCommandContext, ZoomTarget } from './menus.ts';
import { applicationShortcuts, buildMenus, resolveZoomTarget } from './menus.ts';
import { useAppCommands } from './useAppCommands.ts';
import { useNativeAppMenu } from './useNativeAppMenu.ts';

/**
 * Registers the global shortcuts and builds the menu bar from one context, so
 * the two ways of running an application command cannot drift apart.
 */
export function useApplicationMenuCommands(context: ApplicationCommandContext): MenuBarEntry[] {
  const lastFocusTargetRef = useRef<ZoomTarget>('fileList');
  const modalOpenRef = useRef(context.modalOpen);
  modalOpenRef.current = context.modalOpen;
  const setFileListScaleRef = useRef(context.applicationSettings.setFileListScale);
  setFileListScaleRef.current = context.applicationSettings.setFileListScale;
  const setTerminalFontSizeRef = useRef(context.applicationSettings.setTerminalFontSize);
  setTerminalFontSizeRef.current = context.applicationSettings.setTerminalFontSize;

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest('.menu-bar, .menu-dropdown')) return;
      lastFocusTargetRef.current = event.target.closest(
        '.terminal-panel, [data-terminal-input="true"]',
      )
        ? 'terminal'
        : 'fileList';
    };
    document.addEventListener('focusin', onFocusIn, true);
    return () => document.removeEventListener('focusin', onFocusIn, true);
  }, []);

  useEffect(() => {
    const wheelZoom = createWheelZoomState();
    const onWheel = (event: WheelEvent) => {
      const isMac = hostPlatform() === 'macos';
      const zoomModifier = isMac
        ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
        : event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
      const { zoomGesture, direction } = consumeWheelZoomEvent(wheelZoom, {
        timeStamp: event.timeStamp,
        zoomModifier,
        deltaY: event.deltaY,
        deltaMode: event.deltaMode,
      });
      if (zoomGesture || (zoomModifier && !isMac)) {
        event.preventDefault();
      }
      if (!zoomGesture || !direction || modalOpenRef.current) return;
      if (!(event.target instanceof Element)) return;
      if (event.target.closest('.terminal-panel:not(.is-collapsed)')) {
        setTerminalFontSizeRef.current((current) => stepTerminalFontSize(current, direction));
      } else if (event.target.closest('.pane-list')) {
        setFileListScaleRef.current((current) => stepFileListScale(current, direction));
      }
    };
    // Capture phase observes unmodified wheel events even when xterm stops propagation,
    // and cancels intentional zoom gestures before xterm scrolls the terminal.
    window.addEventListener('wheel', onWheel, { passive: false, capture: true });
    return () => window.removeEventListener('wheel', onWheel, true);
  }, []);

  const contextWithZoom: ApplicationCommandContext = {
    ...context,
    getZoomTarget: context.getZoomTarget ?? (() => resolveZoomTarget(lastFocusTargetRef.current)),
  };

  useAppCommands(
    {
      modalOpen: context.modalOpen,
      openDevtools: () => api.app.openDevtools(),
      ...applicationShortcuts(contextWithZoom),
    },
    context.settings.shortcuts.keyboardShortcuts,
  );
  const menus = buildMenus(contextWithZoom);
  useNativeAppMenu(menus, () => context.dialogs.setShowAbout(true), context.modalOpen);
  return menus;
}
