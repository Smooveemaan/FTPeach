/** IPC namespaces resolve at call time after platform initialization. */
export const api: Window['api'] = {
  get appMenu() {
    return window.api.appMenu;
  },
  get app() {
    return window.api.app;
  },
  get dragOut() {
    return window.api.dragOut;
  },
  get fsLocal() {
    return window.api.fsLocal;
  },
  get log() {
    return window.api.log;
  },
  get notifications() {
    return window.api.notifications;
  },
  get openWith() {
    return window.api.openWith;
  },
  get proxy() {
    return window.api.proxy;
  },
  get session() {
    return window.api.session;
  },
  get settings() {
    return window.api.settings;
  },
  get shortcuts() {
    return window.api.shortcuts;
  },
  get sites() {
    return window.api.sites;
  },
  get tabs() {
    return window.api.tabs;
  },
  get terminal() {
    return window.api.terminal;
  },
  get transfer() {
    return window.api.transfer;
  },
  get tray() {
    return window.api.tray;
  },
  get updater() {
    return window.api.updater;
  },
  get vault() {
    return window.api.vault;
  },
};

/** Whether the app runs inside a Flatpak sandbox; resolves to false when omitted in test mocks. */
export function queryIsFlatpak(): Promise<boolean> {
  const host = (
    globalThis as { window?: { api?: { app?: { isFlatpak?: () => Promise<boolean> } } } }
  ).window?.api?.app;
  return typeof host?.isFlatpak === 'function' ? host.isFlatpak() : Promise.resolve(false);
}
