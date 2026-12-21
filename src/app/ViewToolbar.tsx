import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import Icon from '../components/Icon.tsx';
import ToolbarOverflowMenu from '../components/ToolbarOverflowMenu.tsx';
import { GROUP_ITEM_WIDTH, ITEM_WIDTH, useOverflowFold } from '../hooks/useOverflowFold.ts';
import { useRovingTabIndex } from '../hooks/useRovingTabIndex.ts';
import { effectiveBinding } from '../shortcuts/resolve.ts';
import { formatBinding } from '../shortcuts/bindings.ts';
import type { ShortcutOverrides } from '../shortcuts/resolve.ts';
import type { MenuItem } from '../components/MenuItems.tsx';
import { preloadSettingsDialog } from './AppDialogs.tsx';

type PaneOrientation = 'horizontal' | 'vertical';
type Action = () => unknown;
type RefreshAction = () => unknown;

const TOOLBAR_BUTTONS =
  ':scope > button, :scope > .btn-group > button, :scope > .toolbar-overflow-anchor > button';

const preloadSettings = () => {
  void preloadSettingsDialog();
};

interface ViewToolbarProps {
  showLocalPane: boolean;
  toggleLocalPane: Action;
  showRemotePane: boolean;
  toggleRemotePane: Action;
  showTransferQueue: boolean;
  toggleTransferQueue: Action;
  logEnabled: boolean;
  toggleLog: Action;
  effectivePaneOrientation: PaneOrientation;
  paneOrientation: PaneOrientation;
  windowNarrow: boolean;
  togglePaneOrientation: Action;
  hasActiveTransfers: boolean;
  hasPausedTransfers: boolean;
  hasPausableTransfers: boolean;
  canResumeAllTransfers: boolean;
  pauseAllTransfers: Action;
  resumeAllTransfers: (refreshTargets?: RefreshAction) => unknown;
  hasRetryableTransfers: boolean;
  stopAllTransfers: Action;
  retryAllTransfers: (refreshTargets?: RefreshAction) => unknown;
  refreshBothPanes: RefreshAction;
  keyboardShortcuts?: ShortcutOverrides | null | undefined;
  /** `null` until read; the lock shows only once a master password is set. */
  vault?: { configured: boolean; locked: boolean } | null;
  toggleVault?: Action;
  openSettings?: Action | undefined;
}

export default function ViewToolbar({
  showLocalPane,
  toggleLocalPane,
  showRemotePane,
  toggleRemotePane,
  showTransferQueue,
  toggleTransferQueue,
  logEnabled,
  toggleLog,
  effectivePaneOrientation,
  paneOrientation,
  windowNarrow,
  togglePaneOrientation,
  hasActiveTransfers,
  hasPausedTransfers,
  hasPausableTransfers,
  canResumeAllTransfers,
  pauseAllTransfers,
  resumeAllTransfers,
  hasRetryableTransfers,
  stopAllTransfers,
  retryAllTransfers,
  refreshBothPanes,
  keyboardShortcuts,
  vault = null,
  toggleVault = () => undefined,
  openSettings,
}: ViewToolbarProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const roving = useRovingTabIndex(containerRef, TOOLBAR_BUTTONS);

  const vaultShown = !!vault?.configured;
  const vaultLabel = vault?.locked ? t('viewToolbar.unlockVault') : t('viewToolbar.lockVault');
  // Queue playback controls live in the Transfers header while it is open and
  // appear here for the whole time the panel is hidden so the toolbar stays steady.
  const showQueueControls = !showTransferQueue;
  const foldOrder = [
    ...(vaultShown ? [{ key: 'vault', width: ITEM_WIDTH }] : []),
    { key: 'refresh', width: ITEM_WIDTH },
    { key: 'orientation', width: GROUP_ITEM_WIDTH },
    { key: 'log', width: GROUP_ITEM_WIDTH },
    { key: 'queue', width: GROUP_ITEM_WIDTH },
    { key: 'paneRight', width: GROUP_ITEM_WIDTH },
    // Last member of the panel-toggle .btn-group: when it folds, :empty hides
    // the group box and its row gap together.
    { key: 'paneLeft', width: ITEM_WIDTH },
  ];
  // Pinned: pause/play/retry + stop .btn-group while Transfers is hidden
  // (26 + 25 + 6 gap), .toolbar-spacer's own 6px flex gap, plus Settings when provided.
  const baseWidth =
    (showQueueControls ? ITEM_WIDTH + GROUP_ITEM_WIDTH : 0) + 6 + (openSettings ? ITEM_WIDTH : 0);
  const { foldedKeys, hasOverflow } = useOverflowFold({ containerRef, baseWidth, foldOrder });
  const canRetryAllTransfers = !hasActiveTransfers && !hasPausedTransfers && hasRetryableTransfers;

  const refreshShortcut = formatBinding(effectiveBinding('refresh', keyboardShortcuts));
  const refreshPanesTooltip = refreshShortcut
    ? t('viewToolbar.refreshPanesTooltip', { shortcut: refreshShortcut })
    : t('menu.view.refreshBothPanes');

  const settingsShortcut = formatBinding(effectiveBinding('open-settings', keyboardShortcuts));
  const settingsTooltip = settingsShortcut
    ? `${t('settings.shortcuts.actions.openSettings')} (${settingsShortcut})`
    : t('settings.shortcuts.actions.openSettings');

  const overflowItems: MenuItem[] = [
    ...(foldedKeys.has('paneLeft')
      ? [
          {
            label: t('menu.view.leftPane'),
            checked: showLocalPane,
            disabled: showLocalPane && !showRemotePane,
            onClick: toggleLocalPane,
          },
        ]
      : []),
    ...(foldedKeys.has('paneRight')
      ? [
          {
            label: t('menu.view.rightPane'),
            checked: showRemotePane,
            disabled: showRemotePane && !showLocalPane,
            onClick: toggleRemotePane,
          },
        ]
      : []),
    ...(foldedKeys.has('queue')
      ? [
          {
            label: t('menu.view.transferQueue'),
            checked: showTransferQueue,
            onClick: toggleTransferQueue,
          },
        ]
      : []),
    ...(foldedKeys.has('log')
      ? [{ label: t('menu.view.log'), checked: logEnabled, onClick: toggleLog }]
      : []),
    ...(foldedKeys.has('orientation')
      ? [
          {
            label: t('menu.view.stackedPanes'),
            checked: effectivePaneOrientation === 'vertical',
            disabled: windowNarrow,
            onClick: togglePaneOrientation,
          },
        ]
      : []),
    ...(foldedKeys.has('refresh')
      ? [
          {
            label: t('menu.view.refreshBothPanes'),
            shortcut: refreshShortcut,
            onClick: refreshBothPanes,
          },
        ]
      : []),
    ...(vaultShown && foldedKeys.has('vault') ? [{ label: vaultLabel, onClick: toggleVault }] : []),
  ];

  return (
    <div
      className="view-toolbar"
      role="toolbar"
      aria-label={t('menu.view.title')}
      data-tooltip-below
      ref={containerRef}
      onFocusCapture={roving.onFocusCapture}
      onKeyDown={roving.onKeyDown}
    >
      <div className="btn-group">
        {!foldedKeys.has('paneLeft') && (
          <button
            type="button"
            className={`btn btn-icon ${showLocalPane ? 'active' : ''}`}
            data-tooltip={t('viewToolbar.toggleLeftPane')}
            aria-label={t('viewToolbar.toggleLeftPane')}
            aria-pressed={showLocalPane}
            onClick={toggleLocalPane}
            disabled={showLocalPane && !showRemotePane}
          >
            <Icon name="panelLeft" />
          </button>
        )}
        {!foldedKeys.has('paneRight') && (
          <button
            type="button"
            className={`btn btn-icon ${showRemotePane ? 'active' : ''}`}
            data-tooltip={t('viewToolbar.toggleRightPane')}
            aria-label={t('viewToolbar.toggleRightPane')}
            aria-pressed={showRemotePane}
            onClick={toggleRemotePane}
            disabled={showRemotePane && !showLocalPane}
          >
            <Icon name="panelRight" />
          </button>
        )}
        {!foldedKeys.has('queue') && (
          <button
            type="button"
            className={`btn btn-icon ${showTransferQueue ? 'active' : ''}`}
            data-tooltip={t('viewToolbar.toggleTransferQueue')}
            aria-label={t('viewToolbar.toggleTransferQueue')}
            aria-pressed={showTransferQueue}
            onClick={toggleTransferQueue}
          >
            <Icon name="arrowDownUp" />
          </button>
        )}
        {!foldedKeys.has('log') && (
          <button
            type="button"
            className={`btn btn-icon ${logEnabled ? 'active' : ''}`}
            data-action="toggle-log"
            data-tooltip={t('viewToolbar.toggleLog')}
            aria-label={t('viewToolbar.toggleLog')}
            aria-pressed={logEnabled}
            onClick={toggleLog}
          >
            <Icon name="scrollText" />
          </button>
        )}
        {!foldedKeys.has('orientation') && (
          <button
            type="button"
            className={`btn btn-icon orientation-toggle ${effectivePaneOrientation === 'vertical' ? 'active' : ''}`}
            data-tooltip={
              windowNarrow
                ? t('viewToolbar.orientationNarrow')
                : paneOrientation === 'vertical'
                  ? t('viewToolbar.orientationToRow')
                  : t('viewToolbar.orientationToStacked')
            }
            aria-label={t('menu.view.stackedPanes')}
            aria-pressed={effectivePaneOrientation === 'vertical'}
            onClick={togglePaneOrientation}
            disabled={windowNarrow}
          >
            <Icon name="rows" />
          </button>
        )}
      </div>
      {showQueueControls && (
        <div className="btn-group">
          {canResumeAllTransfers ? (
            <button
              type="button"
              className="btn btn-icon armed"
              data-action="transfer-resume-all"
              data-tooltip={t('viewToolbar.resumeAllPaused')}
              aria-label={t('viewToolbar.resumeAllPaused')}
              onClick={() => resumeAllTransfers(refreshBothPanes)}
            >
              <Icon name="play" />
            </button>
          ) : canRetryAllTransfers ? (
            <button
              type="button"
              className="btn btn-icon armed"
              data-action="transfer-retry-all"
              data-tooltip={t('viewToolbar.retryAllStopped')}
              aria-label={t('viewToolbar.retryAllStopped')}
              onClick={() => retryAllTransfers(refreshBothPanes)}
            >
              <Icon name="retry" />
            </button>
          ) : (
            <button
              type="button"
              className={`btn btn-icon ${hasActiveTransfers && hasPausableTransfers ? 'armed' : ''}`}
              data-action="transfer-pause-all"
              data-tooltip={
                hasActiveTransfers && !hasPausableTransfers
                  ? t('viewToolbar.pauseUnsupportedWebdav')
                  : t('viewToolbar.pauseActive')
              }
              aria-label={
                hasActiveTransfers && !hasPausableTransfers
                  ? t('viewToolbar.pauseUnsupportedWebdav')
                  : t('viewToolbar.pauseActive')
              }
              onClick={pauseAllTransfers}
              disabled={!hasActiveTransfers || !hasPausableTransfers}
            >
              <Icon name="pause" />
            </button>
          )}
          <button
            type="button"
            className={`btn btn-icon ${hasActiveTransfers || hasPausedTransfers ? 'armed' : ''}`}
            data-action="transfer-stop-all"
            data-tooltip={t('viewToolbar.stopActive')}
            aria-label={t('viewToolbar.stopActive')}
            onClick={stopAllTransfers}
            disabled={!hasActiveTransfers && !hasPausedTransfers}
          >
            <Icon name="stop" />
          </button>
        </div>
      )}
      {!foldedKeys.has('refresh') && (
        <button
          type="button"
          className="btn btn-icon"
          data-action="refresh-panes"
          data-tooltip={refreshPanesTooltip}
          aria-label={refreshPanesTooltip}
          onClick={refreshBothPanes}
        >
          <Icon name="refresh" />
        </button>
      )}
      {vaultShown && !foldedKeys.has('vault') && (
        /* Coloured as in Settings → Security: red locked, green open. */
        <button
          type="button"
          className={`btn btn-icon vault-lock-toggle ${vault.locked ? 'is-locked' : 'is-unlocked'}`}
          data-tooltip={vaultLabel}
          aria-label={vaultLabel}
          onClick={toggleVault}
        >
          <Icon name={vault.locked ? 'lock' : 'lockOpen'} />
        </button>
      )}
      <span className="toolbar-spacer" />
      {hasOverflow && <ToolbarOverflowMenu items={overflowItems} />}
      {openSettings && (
        <button
          type="button"
          className="btn btn-icon view-toolbar-settings"
          data-tooltip={settingsTooltip}
          aria-label={t('settings.shortcuts.actions.openSettings')}
          aria-haspopup="dialog"
          onPointerEnter={preloadSettings}
          onFocus={preloadSettings}
          onClick={openSettings}
        >
          <Icon name="settings" />
        </button>
      )}
    </div>
  );
}
