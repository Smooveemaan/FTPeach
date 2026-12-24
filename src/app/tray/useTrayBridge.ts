import { useEffect, useRef } from 'react';
import type { SettingsUpdaters } from '../../features/settings/index.ts';
import {
  getBatchTransferIds,
  getEvictedBatchProgress,
  getTransfersSnapshot,
  subscribeTransfers,
} from '../../features/transfers/index.ts';
import { api } from '../../platform/api/index.ts';
import { persistSetting } from '../../platform/persistSetting.ts';
import { reportRejection } from '../../shared/asyncFailure.ts';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import type { PaneId } from '../../shared/paneContracts.ts';
import type { Translate } from '../../shared/translate.ts';
import {
  buildTrayModel,
  createTransfersSpeedMeter,
  createTrayModelSender,
  deriveTrayAppState,
  taskbarProgressPercent,
} from './trayModel.ts';
import type { TrayModelInput, TrayModelSender } from './trayModel.ts';
import type { QuitWhenIdleModel } from '../quit/useQuitWhenIdle.ts';

type TrayApi = Pick<typeof api.tray, 'setModel' | 'onAction'>;

/**
 * A stalled transfer sends no progress, so nothing would rebuild the model and
 * the last speed would stay. Looking again after this long, a little past the
 * point a transfer counts as stalled, lets it read 0.
 */
const STALL_RECHECK_MS = 2500;

export interface TrayBridgeOptions {
  t: Translate;
  transfers: TrayModelInput['transfers'];
  pauseAllTransfers: () => void;
  resumeAllTransfers: () => void;
  quit: Pick<
    QuitWhenIdleModel,
    'pending' | 'promptOpen' | 'request' | 'requestInstallUpdate' | 'cancel'
  >;
  settings: TrayModelInput['settings'];
  updateTransfers: SettingsUpdaters['transfers'];
  updateInterface?: SettingsUpdaters['interface'];
  /** Connectable sites, most recent first. */
  recentSites: TrayModelInput['recentSites'];
  connectableSites: readonly ManagedSite[];
  connectSavedSite: (site: ManagedSite, paneId?: PaneId) => void;
  freeConnectTargetPaneId: PaneId | null;
  /** Downloaded update version ready to install, or `null` when none is staged. */
  updateVersion?: string | null;
  trayApi?: TrayApi;
  persist?: (patch: Record<string, unknown>) => void;
}

/**
 * Keeps the tray icon's menu in step with the window and carries out what is
 * clicked in it. The renderer stays the source of truth: the backend only
 * draws the model it is sent and reports clicks back as `tray:action`, which
 * are handled by the same functions the window's own controls call.
 */
export function useTrayBridge({
  t,
  transfers,
  pauseAllTransfers,
  resumeAllTransfers,
  quit,
  settings,
  updateTransfers,
  updateInterface,
  recentSites,
  connectableSites,
  connectSavedSite,
  freeConnectTargetPaneId,
  updateVersion = null,
  trayApi = api.tray,
  persist = persistSetting,
}: TrayBridgeOptions): void {
  const { pending: quitPending, promptOpen: quitPromptOpen } = quit;
  const { transferSpeedLimitKBps, preventSleepDuringTransfers, notifyOnTransferComplete } =
    settings;
  const input = {
    t,
    transfers,
    settings: { transferSpeedLimitKBps, preventSleepDuringTransfers, notifyOnTransferComplete },
    recentSites,
    quit: { pending: quitPending, promptOpen: quitPromptOpen },
    updateVersion,
  };
  const inputRef = useRef(input);
  inputRef.current = input;
  const senderRef = useRef<TrayModelSender | null>(null);
  useEffect(() => {
    const measureSpeed = createTransfersSpeedMeter();
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const sender = createTrayModelSender({
      build: () => {
        const input = inputRef.current;
        const rows = Object.values(getTransfersSnapshot());
        const speed = measureSpeed(rows);
        clearTimeout(stallTimer);
        stallTimer = speed ? setTimeout(sender.tick, STALL_RECHECK_MS) : undefined;
        const active = input.transfers.activeTransfersCount > 0;
        const appState = deriveTrayAppState(input.transfers);
        return buildTrayModel({
          ...input,
          progressPercent: taskbarProgressPercent(
            rows,
            appState,
            input.transfers.activeTransfersCount,
            getBatchTransferIds(),
            getEvictedBatchProgress(),
          ),
          speedBytesPerSecond: active ? speed : null,
        });
      },
      send: (model) => reportRejection(trayApi.setModel(model)),
    });
    senderRef.current = sender;
    sender.update();
    const unsubscribe = subscribeTransfers(sender.tick);
    return () => {
      unsubscribe();
      clearTimeout(stallTimer);
      sender.dispose();
      senderRef.current = null;
    };
  }, [trayApi]);

  const {
    hasActiveTransfers,
    activeTransfersCount,
    hasPausableTransfers,
    canResumeAllTransfers,
    hasPausedTransfers,
    pausedTransfersCount,
    hasRetryableTransfers,
  } = transfers;
  useEffect(() => {
    senderRef.current?.update();
  }, [
    t,
    hasActiveTransfers,
    activeTransfersCount,
    hasPausableTransfers,
    canResumeAllTransfers,
    hasPausedTransfers,
    pausedTransfersCount,
    hasRetryableTransfers,
    transferSpeedLimitKBps,
    preventSleepDuringTransfers,
    notifyOnTransferComplete,
    recentSites,
    quitPending,
    quitPromptOpen,
    updateVersion,
  ]);

  const actions = {
    pauseAllTransfers,
    resumeAllTransfers,
    quit,
    connectableSites,
    connectSavedSite,
    freeConnectTargetPaneId,
    // Settings changed from the tray go the way a toggle in the window does:
    // into the state at once, and to the store shortly after. The backend
    // applies the speed limit and sleep prevention as it stores them.
    changeTransfers: (patch: Partial<TrayModelInput['settings']>) => {
      updateTransfers(patch);
      persist(patch);
    },
    hideMenuBarIcon: () => {
      updateInterface?.({ showMenuBarIcon: false });
      persist({ showMenuBarIcon: false });
    },
  };
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  useEffect(
    () =>
      trayApi.onAction((action) => {
        const actions = actionsRef.current;
        switch (action.kind) {
          case 'pauseAll':
            actions.pauseAllTransfers();
            return;
          case 'resumeAll':
            actions.resumeAllTransfers();
            return;
          case 'setSpeedLimit':
            actions.changeTransfers({ transferSpeedLimitKBps: action.kbps });
            return;
          case 'setPreventSleep':
            actions.changeTransfers({ preventSleepDuringTransfers: action.enabled });
            return;
          case 'setNotifyOnComplete':
            actions.changeTransfers({ notifyOnTransferComplete: action.enabled });
            return;
          case 'connect': {
            // The backend has already brought the window back. A site
            // deleted since the menu was drawn is simply not there.
            const site = actions.connectableSites.find((entry) => entry.id === action.siteId);
            if (site) actions.connectSavedSite(site, actions.freeConnectTargetPaneId ?? undefined);
            return;
          }
          case 'quitRequested':
            actions.quit.request(action.unsyncedEdits ?? 0);
            return;
          case 'installUpdate':
            actions.quit.requestInstallUpdate(action.unsyncedEdits ?? 0);
            return;
          case 'cancelQuit':
            actions.quit.cancel();
            return;
          case 'hideMenuBarIcon':
            actions.hideMenuBarIcon();
            return;
        }
      }),
    [trayApi],
  );
}
