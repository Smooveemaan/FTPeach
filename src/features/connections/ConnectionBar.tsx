import React, { useLayoutEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import ProtocolSelect from './ProtocolSelect.tsx';
import Icon from '../../components/Icon.tsx';
import ToolbarOverflowMenu from '../../components/ToolbarOverflowMenu.tsx';
import PasswordInput from '../../components/PasswordInput.tsx';
import {
  DEFAULT_PORTS,
  portAfterProtocolChange,
  saveLastProtocol,
} from '../../shared/siteContracts.ts';
import type { ConnectionForm, SiteProtocol } from '../../shared/siteContracts.ts';
import type { PaneStatus } from '../../shared/paneContracts.ts';
import { handler } from '../../shared/asyncFailure.ts';
import { api } from '../../platform/api/index.ts';

type ConnectionVisualState = 'idle' | 'connecting' | 'connected' | 'paused';
type TextFieldKey = 'host' | 'port' | 'webdavUrl' | 'user' | 'password' | 'keyPassphrase';

interface ConnectionBarProps {
  form: ConnectionForm;
  onChange: (form: ConnectionForm) => void;
  status: PaneStatus;
  onConnect: () => unknown;
  onDisconnect: () => unknown;
  onCancelConnect: () => unknown;
  onSaveSite: () => unknown;
  onOpenTerminal?: (() => unknown) | undefined;
  terminalActive?: boolean | undefined;
  narrow?: boolean;
  connectionVisualState: ConnectionVisualState;
  onOpenSiteManager: () => unknown;
  leadingSlot?: ReactNode;
}

export default function ConnectionBar({
  form,
  onChange,
  status,
  onConnect,
  onDisconnect,
  onCancelConnect,
  onSaveSite,
  onOpenTerminal,
  terminalActive,
  narrow,
  connectionVisualState,
  onOpenSiteManager,
  leadingSlot,
}: ConnectionBarProps) {
  const { t } = useTranslation();
  const isBusy = status === 'connecting';
  const isConnected = status === 'connected';
  const isKeyAuth = form.protocol === 'sftp' && form.useKeyAuth;
  const isWebdav = form.protocol === 'webdav';
  const [rsaKeySelected, setRsaKeySelected] = useState(false);
  const hostRef = useRef<HTMLInputElement>(null);
  const webdavUrlRef = useRef<HTMLInputElement>(null);
  const [addressInvalid, setAddressInvalid] = useState(false);
  const showAddressInvalid =
    addressInvalid && !isConnected && !isBusy && !(isWebdav ? form.webdavUrl : form.host).trim();

  // Like the file pane toolbars, the narrow form folds its utility buttons into
  // a "more" menu once the first row cannot hold them beside the address at its
  // minimum width; the pane's floor counts the folded row (usePaneSourceMinWidth).
  const rowRef = useRef<HTMLDivElement>(null);
  const toolsWidthRef = useRef(0);
  const [toolsFolded, setToolsFolded] = useState(false);
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return undefined;
    // The other controls widen with a label or a late font without resizing
    // the row, so each of them is observed too.
    const resizes = new ResizeObserver(() => measure());
    const mutations = new MutationObserver(() => measure());
    function measure() {
      if (!row || row.clientWidth === 0) return;
      const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
      let others = -gap;
      for (const child of row.children) {
        if (!(child instanceof HTMLElement)) continue;
        resizes.observe(child);
        if (child.matches('.connection-tools')) toolsWidthRef.current = child.offsetWidth;
        if (child.matches('.connection-tools, .toolbar-overflow-anchor')) continue;
        others +=
          gap +
          (child.matches('.field-host, .field-webdav-url')
            ? parseFloat(getComputedStyle(child).minWidth) || 0
            : child.offsetWidth);
      }
      setToolsFolded(row.clientWidth - others < toolsWidthRef.current + gap);
    }
    resizes.observe(row);
    mutations.observe(row, { childList: true, subtree: true, characterData: true });
    measure();
    return () => {
      resizes.disconnect();
      mutations.disconnect();
    };
  }, [narrow]);

  const handleField = (key: TextFieldKey) => (e: ChangeEvent<HTMLInputElement>) => {
    if (key === 'host' || key === 'webdavUrl') setAddressInvalid(false);
    onChange({ ...form, [key]: e.target.value });
  };

  const handleProtocolChange = (protocol: SiteProtocol) => {
    setAddressInvalid(false);
    saveLastProtocol(protocol);
    onChange({ ...form, protocol, port: portAfterProtocolChange(form.port) });
  };

  const chooseKeyFile = async () => {
    const selected = await api.fsLocal.selectKeyFile();
    if (selected) {
      setRsaKeySelected(selected.isRsa);
      onChange({ ...form, keyPath: selected.path });
    }
  };

  const chooseCaCertFile = async () => {
    const selected = await api.fsLocal.selectCaCertFile();
    if (typeof selected === 'string' && selected) onChange({ ...form, caCertPath: selected });
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isConnected || isBusy) return;
    const address = (isWebdav ? form.webdavUrl : form.host).trim();
    if (!address) {
      setAddressInvalid(true);
      (isWebdav ? webdavUrlRef : hostRef).current?.focus();
      return;
    }
    setAddressInvalid(false);
    onConnect();
  };

  const saveConnectionButton = (
    <button
      key="save-connection"
      type="button"
      className="btn btn-icon"
      data-tooltip={t('menu.file.saveConnection')}
      aria-label={t('menu.file.saveConnection')}
      disabled={!(isWebdav ? form.webdavUrl : form.host)}
      onClick={onSaveSite}
    >
      <Icon name="star" size={14} />
    </button>
  );

  const isSftp = form.protocol === 'sftp';
  const terminalActionLabel = !isConnected
    ? t('terminal.connectAndOpen')
    : terminalActive
      ? t('terminal.close')
      : t('terminal.open');
  const terminalTooltip = !isSftp ? t('terminal.sftpOnlyTooltip') : terminalActionLabel;
  const terminalButton = onOpenTerminal ? (
    <button
      key="toggle-terminal"
      type="button"
      className={`btn btn-icon terminal-toggle-btn ${terminalActive ? 'active' : ''}`}
      data-action="toggle-terminal"
      data-tooltip={terminalTooltip}
      aria-label={terminalTooltip}
      aria-pressed={isSftp && isConnected ? Boolean(terminalActive) : undefined}
      disabled={!isSftp || isBusy || (!isConnected && !form.host)}
      onClick={onOpenTerminal}
    >
      <Icon name="terminal" size={14} />
    </button>
  ) : null;

  const protocolSelect = (
    <ProtocolSelect
      key="protocol"
      value={form.protocol}
      onChange={handleProtocolChange}
      disabled={isConnected || isBusy}
    />
  );

  const protocolWarning = form.protocol === 'ftp' && (
    <span
      key="protocol-warning"
      className="protocol-select-insecure"
      role="img"
      aria-label={t('protocolSelect.insecureWarning')}
      data-tooltip={t('protocolSelect.insecureWarning')}
    >
      <Icon name="triangleAlert" size={13} />
    </span>
  );

  const hostField = (
    <input
      key="host"
      ref={hostRef}
      className="field-host"
      spellCheck={false}
      autoCapitalize="off"
      autoComplete="off"
      placeholder={t('connectionBar.fields.address')}
      maxLength={255}
      aria-label={t('connectionBar.fields.address')}
      aria-invalid={showAddressInvalid || undefined}
      value={form.host}
      onChange={handleField('host')}
      disabled={isConnected || isBusy}
    />
  );

  const portField = (
    <input
      key="port"
      className="field-port"
      inputMode="numeric"
      spellCheck={false}
      autoCapitalize="off"
      autoComplete="off"
      // An empty port is the protocol's default, so that is what the field shows.
      placeholder={DEFAULT_PORTS[form.protocol] || t('connectionBar.fields.port')}
      aria-label={t('connectionBar.fields.port')}
      value={form.port}
      onChange={handleField('port')}
      disabled={isConnected || isBusy}
    />
  );

  const webdavUrlField = (
    <input
      key="webdavUrl"
      ref={webdavUrlRef}
      className="field-webdav-url"
      spellCheck={false}
      autoCapitalize="off"
      autoComplete="off"
      placeholder={t('connectionBar.fields.address')}
      aria-label={t('connectionBar.fields.address')}
      aria-invalid={showAddressInvalid || undefined}
      value={form.webdavUrl}
      onChange={handleField('webdavUrl')}
      disabled={isConnected || isBusy}
    />
  );

  const userField = (
    <input
      key="user"
      className="field-user"
      spellCheck={false}
      autoCapitalize="off"
      autoComplete="off"
      placeholder={t('connectionBar.fields.user')}
      aria-label={t('connectionBar.fields.user')}
      value={form.user}
      onChange={handleField('user')}
      disabled={isConnected || isBusy}
    />
  );

  const passField = (
    <PasswordInput
      key="pass"
      className="field-pass"
      autoComplete="new-password"
      placeholder={t('connectionBar.fields.password')}
      aria-label={t('connectionBar.fields.password')}
      value={form.password}
      onChange={handleField('password')}
      disabled={isConnected || isBusy}
    />
  );

  const keyPathField = (
    <React.Fragment key="keypath">
      <button
        type="button"
        className="btn btn-icon"
        aria-label={t('siteManagerDialog.fields.keyFile')}
        data-tooltip={form.keyPath || t('connectionBar.fields.chooseKeyFile')}
        onClick={handler(chooseKeyFile)}
        disabled={isConnected || isBusy}
      >
        <Icon name="key" size={14} />
      </button>
      {rsaKeySelected && (
        <span
          className="protocol-select-insecure"
          role="img"
          aria-label={t('connectionBar.rsaKeyWarning')}
          data-tooltip={t('connectionBar.rsaKeyWarning')}
        >
          <Icon name="triangleAlert" size={13} />
        </span>
      )}
    </React.Fragment>
  );

  const passphraseField = (
    <PasswordInput
      key="passphrase"
      className="field-pass"
      autoComplete="new-password"
      placeholder={t('connectionBar.fields.passphrase')}
      aria-label={t('connectionBar.fields.passphrase')}
      value={form.keyPassphrase}
      onChange={handleField('keyPassphrase')}
      disabled={isConnected || isBusy}
    />
  );

  const secureToggle = (form.protocol === 'ftps' || isWebdav) && (
    <label
      key="secure"
      className="secure-toggle"
      data-tooltip={t('connectionBar.secureToggle.tooltip')}
    >
      <input
        type="checkbox"
        checked={!form.allowInvalidCert}
        onChange={(e) => onChange({ ...form, allowInvalidCert: !e.target.checked })}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.click();
          }
        }}
        disabled={isConnected || isBusy}
      />
      {t('connectionBar.secureToggle.label')}
    </label>
  );

  const cleartextToggle = isWebdav && /^http:\/\//i.test(form.webdavUrl.trim()) && (
    <label
      key="cleartext"
      className="secure-toggle"
      data-tooltip={t('connectionBar.cleartextToggle.tooltip')}
    >
      <input
        type="checkbox"
        checked={form.allowCleartextAuth}
        onChange={(e) => onChange({ ...form, allowCleartextAuth: e.target.checked })}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.click();
          }
        }}
        disabled={isConnected || isBusy}
      />
      {t('connectionBar.cleartextToggle.label')}
    </label>
  );

  const caCertField = (form.protocol === 'ftps' || isWebdav) && (
    <button
      key="cacert"
      type="button"
      className="btn btn-icon"
      aria-label={t('siteManagerDialog.fields.caCertFile')}
      data-tooltip={form.caCertPath || t('connectionBar.fields.chooseCaCertFile')}
      onClick={handler(chooseCaCertFile)}
      disabled={isConnected || isBusy || form.allowInvalidCert}
    >
      <Icon name="badgeCheck" size={14} />
    </button>
  );

  const credentialFields = isKeyAuth ? (
    <React.Fragment key="credentials">
      {passphraseField}
      {keyPathField}
    </React.Fragment>
  ) : (
    <React.Fragment key="credentials">
      {passField}
      {caCertField}
    </React.Fragment>
  );

  const authToggle = form.protocol === 'sftp' && (
    <label
      key="keyauth"
      className="secure-toggle"
      data-tooltip={t('connectionBar.authToggle.tooltip')}
    >
      <input
        type="checkbox"
        checked={!!form.useKeyAuth}
        onChange={(e) => {
          const useKeyAuth = e.target.checked;
          onChange({ ...form, useKeyAuth, password: useKeyAuth ? '' : form.password });
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.click();
          }
        }}
        disabled={isConnected || isBusy}
      />
      {t('connectionBar.authToggle.label')}
    </label>
  );

  const connectButton = (
    <React.Fragment key="connect">
      {!isConnected ? (
        <button
          type={isBusy ? 'button' : 'submit'}
          className={`btn btn-icon connect-toggle-btn state-${connectionVisualState}`}
          data-tooltip={
            isBusy
              ? t('connectionBar.connectTooltip.cancel')
              : t('connectionBar.connectTooltip.connect')
          }
          aria-label={
            isBusy
              ? t('connectionBar.connectTooltip.cancel')
              : t('connectionBar.connectTooltip.connect')
          }
          onClick={
            isBusy
              ? (e) => {
                  e.preventDefault();
                  onCancelConnect();
                }
              : undefined
          }
        >
          <Icon name={isBusy ? 'stop' : 'power'} size={14} />
        </button>
      ) : (
        <button
          type="button"
          className={`btn btn-icon connect-toggle-btn state-${connectionVisualState}`}
          data-tooltip={t('connectionBar.connectTooltip.disconnect')}
          aria-label={t('connectionBar.connectTooltip.disconnect')}
          onClick={onDisconnect}
        >
          <Icon name="power" size={14} />
        </button>
      )}
    </React.Fragment>
  );

  const manageBookmarksButton = (
    <button
      key="manage-bookmarks"
      type="button"
      className="btn btn-icon"
      data-tooltip={t('menu.file.manageBookmarks')}
      aria-label={t('menu.file.manageBookmarks')}
      onClick={onOpenSiteManager}
    >
      <Icon name="bookmark" size={14} />
    </button>
  );

  const utilityGroup = (
    <div className="btn-group connection-tools">
      {manageBookmarksButton}
      {saveConnectionButton}
      {terminalButton}
    </div>
  );

  const foldedUtilities = (
    <ToolbarOverflowMenu
      items={[
        { label: t('menu.file.manageBookmarks'), onClick: onOpenSiteManager },
        {
          label: t('menu.file.saveConnection'),
          disabled: !(isWebdav ? form.webdavUrl : form.host),
          onClick: onSaveSite,
        },
        ...(onOpenTerminal
          ? [
              {
                label: terminalActionLabel,
                disabled: !isSftp || isBusy || (!isConnected && !form.host),
                onClick: onOpenTerminal,
              },
            ]
          : []),
      ]}
    />
  );

  return (
    <form className={`connection-bar ${narrow ? 'narrow' : ''}`} onSubmit={handleSubmit}>
      {narrow ? (
        <>
          {/* Two fixed rows instead of one wrapping one — see the .narrow
              CSS rule for why: a plain flex-wrap reflow has a different,
              ambiguous break point at every in-between width. */}
          <div className="connection-row" ref={rowRef}>
            {leadingSlot}
            {connectButton}
            {toolsFolded ? foldedUtilities : utilityGroup}
            {protocolSelect}
            {protocolWarning}
            {isWebdav ? (
              webdavUrlField
            ) : (
              <React.Fragment key="hostport">
                {hostField}
                {portField}
              </React.Fragment>
            )}
          </div>
          {/* connection-row-credentials: matches .pane-path's height (see
              theme.css) so this row lands level with the address bar on a
              local pane instead of hugging directly under the row above.
              Port stays up in row 1 with host regardless of width — see
              .field-host/.field-port's own min-width floors — rather than
              moving down here, so its position stays predictable instead of
              jumping rows as the pane resizes. */}
          <div className="connection-row connection-row-credentials">
            {userField}
            {credentialFields}
            {secureToggle}
            {cleartextToggle}
            {authToggle}
          </div>
        </>
      ) : (
        <>
          {connectButton}
          {utilityGroup}
          {protocolSelect}
          {protocolWarning}
          {isWebdav ? (
            webdavUrlField
          ) : (
            <React.Fragment key="hostport">
              {hostField}
              {portField}
            </React.Fragment>
          )}
          {userField}
          {credentialFields}
          {secureToggle}
          {cleartextToggle}
          {authToggle}
        </>
      )}
    </form>
  );
}
