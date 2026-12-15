import type { createAppMenuApi } from './api/appMenu.ts';
import type { createFilesystemApi } from './api/filesystem.ts';
import type { createProxyApi } from './api/proxy.ts';
import type { createSessionApi } from './api/session.ts';
import type { createSettingsApi } from './api/settings.ts';
import type { createSitesApi } from './api/sites.ts';
import type { createTabsApi } from './api/tabs.ts';
import type { createTerminalApi } from './api/terminal.ts';
import type { createTransferApi } from './api/transfers.ts';
import type { createTrayApi } from './api/tray.ts';
import type { createUpdaterApi } from './api/updater.ts';
import type {
  AppSettings,
  ExportSecrets,
  ExportSettingsResult,
  ImportPreviewResult,
  ImportSettingsResult,
  SettingsTransferOptions,
} from './api/settings.ts';
import type {
  CommandResult,
  OpenWithChange,
  OpenWithProgress,
  ApplicationCandidate,
  RecoveredEdit,
  Unsubscribe,
  VaultLocked,
} from './ipcContracts.ts';
import type { DragOutMotion, DragOutFile } from './api/dragOut.ts';
import type { LogEntry } from '../shared/logEntry.ts';
import type { SiteProtocol } from '../shared/siteContracts.ts';

export {};

declare global {
  interface Window {
    __FTPEACH_INITIAL_APPEARANCE__?: {
      theme: string;
      colorScheme: string;
      resolvedTheme?: 'light' | 'dark' | null;
      frameColors?: {
        background: [number, number, number];
        border: [number, number, number];
        panel: [number, number, number];
      };
      language?: string | null;
      interfaceScale?: number;
      fileListScale?: number;
      showLocalPane?: boolean;
      showRemotePane?: boolean;
      showTransferQueue?: boolean;
      logEnabled?: boolean;
      coloredTabs?: boolean;
      saveSessionOnExit?: boolean;
      paneOrientation?: 'horizontal' | 'vertical';
      splitRatio?: number;
      transferQueueHeight?: number;
      logPanelHeight?: number;
      transferLogSplitRatio?: number;
      terminalSplitRatio?: number;
      localColumns?: { a: string[]; b: string[] };
      remoteColumns?: { a: string[]; b: string[] };
      localColumnWidths?: { a: Record<string, number>; b: Record<string, number> };
      remoteColumnWidths?: { a: Record<string, number>; b: Record<string, number> };
      transferColumnWidths?: Record<string, number>;
      transferHiddenColumns?: string[];
      transferColumnOrder?: string[];
    };
    api: {
      fsLocal: ReturnType<typeof createFilesystemApi>;
      proxy: ReturnType<typeof createProxyApi>;
      session: ReturnType<typeof createSessionApi>;
      settings: ReturnType<typeof createSettingsApi>;
      sites: ReturnType<typeof createSitesApi>;
      tabs: ReturnType<typeof createTabsApi>;
      terminal: ReturnType<typeof createTerminalApi>;
      transfer: ReturnType<typeof createTransferApi>;
      updater: ReturnType<typeof createUpdaterApi>;
      vault: {
        lockState: () => Promise<{ configured: boolean; locked: boolean }>;
        status: () => Promise<{
          configured: boolean;
          locked: boolean;
          systemUnlockAvailable: boolean;
          systemUnlockEnabled: boolean;
          damaged?: boolean;
          portable?: boolean;
        }>;
        unlock: (masterPassword: string) => Promise<CommandResult>;
        unlockSystem: () => Promise<CommandResult>;
        lock: () => Promise<CommandResult>;
        /** Tells the backend the user has been seen, postponing the idle lock. */
        noteActivity: () => void;
        /** The backend locked the vault itself; the payload says why. */
        onLocked: (callback: (locked: VaultLocked) => void) => Unsubscribe;
        /** The vault was opened, by whichever window or prompt did it. */
        onUnlocked: (callback: () => void) => Unsubscribe;
        setup: (masterPassword: string) => Promise<CommandResult>;
        enableSystemUnlock: () => Promise<CommandResult>;
        disableSystemUnlock: () => Promise<CommandResult>;
        changePassword: (oldPassword: string, newPassword: string) => Promise<CommandResult>;
        reset: () => Promise<CommandResult>;
        useSystemProtection: () => Promise<CommandResult>;
      };
      notifications: {
        transfersComplete: (summary: {
          succeeded: number;
          failed: number;
          title: string;
          body: string;
        }) => Promise<CommandResult>;
      };
      shortcuts: {
        onKeyDown: (callback: (event: KeyboardEvent) => void) => () => void;
      };
      log: {
        /** Opens the folder the log files are written to. */
        openFolder: (folder: string) => Promise<CommandResult>;
        /** The protocol log the backend still holds, oldest first; empty on failure. */
        recent: () => Promise<LogEntry[]>;
        save: (content: string) => Promise<CommandResult & { canceled?: boolean; path?: string }>;
        exportDiagnostics: () => Promise<CommandResult & { canceled?: boolean; path?: string }>;
        onMessage: (callback: (batch: LogEntry[]) => void) => Unsubscribe;
      };
      app: {
        version: () => Promise<string>;
        isFlatpak: () => Promise<boolean>;
        doubleClickTime: () => Promise<number | null>;
        systemHourCycle: () => Promise<'h12' | 'h23' | null>;
        setWindowTheme: (
          theme: string,
          colors: {
            background: [number, number, number];
            border: [number, number, number];
            confirmation: {
              light: boolean;
              colorScheme: string;
              background: [number, number, number];
            };
          },
          options?: { borderOnly?: boolean },
        ) => void;
        resetLayout: () => Promise<CommandResult & { settings?: AppSettings }>;
        exportSettings: (
          options: SettingsTransferOptions,
          secrets?: ExportSecrets,
        ) => Promise<ExportSettingsResult>;
        /** Chooses and checks the file; `importApply` or `importDiscard` answers it. */
        importPreview: (options: SettingsTransferOptions) => Promise<ImportPreviewResult>;
        /** Imports the previewed file, with its passwords when `password` opens them. */
        importApply: (password: string | null) => Promise<ImportSettingsResult>;
        importDiscard: () => Promise<CommandResult>;
        openExternal: (url: string) => Promise<unknown>;
        openDevtools: () => Promise<unknown>;
        /** Opens the window's system menu at the pointer, as a native title bar does. */
        showSystemMenu: () => Promise<unknown>;
        /** Signals that the initial workspace is ready for the hidden main window to appear. */
        windowReady: () => void;
        /** Quits without asking about running transfers again. */
        quit: (preserveEdits?: boolean) => Promise<unknown>;
      };
      tray: ReturnType<typeof createTrayApi>;
      appMenu: ReturnType<typeof createAppMenuApi>;
      openWith: {
        start: (
          connectionId: string,
          remotePath: string,
          id: string,
          application: string | null,
          choose?: boolean,
        ) => Promise<CommandResult & { id?: string; localPath?: string }>;
        stop: (id: string) => Promise<unknown>;
        markSynced: (id: string, revision: string) => Promise<CommandResult>;
        recoveredEdits: () => Promise<RecoveredEdit[]>;
        revealRecoveredEdits: () => Promise<CommandResult>;
        discardRecoveredEdits: () => Promise<CommandResult>;
        applications: (fileName: string) => Promise<ApplicationCandidate[]>;
        onChanged: (callback: (payload: OpenWithChange) => void) => Unsubscribe;
        onProgress: (callback: (payload: OpenWithProgress) => void) => Unsubscribe;
      };
      dragOut: {
        onMotion: (callback: (motion: DragOutMotion) => void) => Unsubscribe;
        start: (
          connectionId: string,
          protocol: SiteProtocol,
          files: DragOutFile[],
        ) => Promise<CommandResult>;
        startLocal: (paths: string[]) => Promise<CommandResult>;
      };
    };
  }
}
