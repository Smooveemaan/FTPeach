import assert from 'node:assert/strict';
import test from 'node:test';
import { createPaneSessionLifecycle } from '../../../src/features/file-browser/panes/createPaneSessionLifecycle.ts';
import { makeTab } from '../../../src/features/file-browser/panes/paneModel.ts';
import type { CommandResult } from '../../../src/platform/ipcContracts.ts';
import { CONNECTED, hostKeyUnconfirmed, paneClient } from '../helpers/paneClient.ts';

function harness(
  reply?: Parameters<typeof paneClient>[0],
  listing: CommandResult | Promise<CommandResult> = { ok: true },
) {
  const h = paneClient(reply);
  const tab = makeTab('tab');
  const requests = { a: 0, b: 0 };
  const events: string[] = [];
  const refreshes: string[] = [];
  const listingErrors: string[] = [];
  let retry: (() => unknown) | undefined;
  const lifecycle = createPaneSessionLifecycle({
    client: h.client,
    connectTimeout: 20,
    ftpActiveMode: true,
    panes: tab.panes,
    activeTabId: tab.id,
    setTabs: (updater) => {
      const next = typeof updater === 'function' ? updater([tab]) : updater;
      Object.assign(tab, next[0]);
    },
    updatePane: (id, patch) => {
      tab.panes[id] = {
        ...tab.panes[id],
        ...(typeof patch === 'function' ? patch(tab.panes[id]) : patch),
      };
    },
    ensureRequestIds: () => requests,
    refreshPane: async (_id, path) => {
      refreshes.push(path);
      listingErrors.push(tab.panes.b.errorMessage);
      return listing;
    },
    pushRecentSite: (id) => {
      events.push(`recent:${id}`);
    },
    onVaultUnlockRequired: (callback) => {
      retry = callback;
    },
    inFlightRefreshesRef: { current: {} },
    stopTransfersForConnection: async (id) => {
      events.push(`stop:${id}`);
    },
  });
  return { ...h, tab, requests, events, refreshes, listingErrors, lifecycle, retry: () => retry };
}

test('a typed-in FTPS server is sent as it is, and becomes connected only after its first listing', async () => {
  const h = harness();
  h.tab.panes.b.form = {
    ...h.tab.panes.b.form,
    protocol: 'ftps',
    host: 'example.org',
    port: '990',
  };
  await h.lifecycle.connectPane('b', undefined, undefined, 'tab', '/saved')();
  const args = h.calls[0]!.args!;
  assert.deepEqual(args.request, {
    kind: 'direct',
    server: {
      protocol: 'ftps',
      host: 'example.org',
      port: 990,
      webdavUrl: '',
      user: '',
      remotePath: '/',
      allowInvalidCert: false,
      allowCleartextAuth: false,
      caCertPath: '',
      useKeyAuth: false,
      keyPath: '',
      openTerminalOnConnect: false,
      encoding: '',
      maxConnections: null,
    },
    credentials: { password: '', keyPassphrase: '' },
  });
  // The window's own timeout and FTP mode, which may be a previewed change.
  assert.deepEqual(args.settings, { timeoutMs: 20, activeMode: true });
  assert.deepEqual(h.refreshes, ['/saved']);
  assert.equal(h.tab.panes.b.status, 'connected');
});

test('failed initial listing closes the half-open session and leaves an error state', async () => {
  const h = harness(undefined, { ok: false, errorCode: 'permissionDenied', error: 'denied' });
  await h.lifecycle.connectPane('b')();
  assert.equal(h.tab.panes.b.status, 'error');
  assert.ok(h.tab.panes.b.errorMessage);
  assert.deepEqual(
    h.calls.map((call) => call.command),
    ['session_connect', 'session_disconnect'],
  );
});

test('invalid WebDAV addresses stay in the pane without starting a session', async () => {
  for (const webdavUrl of ['localhost', 'localhost:6065', 'ftp://localhost:6065/']) {
    const h = harness();
    h.tab.panes.b.form = { ...h.tab.panes.b.form, protocol: 'webdav', webdavUrl };
    await h.lifecycle.connectPane('b')();
    assert.equal(h.tab.panes.b.status, 'error');
    assert.ok(h.tab.panes.b.errorMessage);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.refreshes, []);
  }
});

test('WebDAV accepts an absolute URL with a custom port', async () => {
  const h = harness();
  h.tab.panes.b.form = {
    ...h.tab.panes.b.form,
    protocol: 'webdav',
    webdavUrl: 'http://localhost:6065/',
  };
  await h.lifecycle.connectPane('b')();
  assert.equal(h.tab.panes.b.status, 'connected');
  const request = h.calls[0]!.args!.request as { server: { webdavUrl: string } };
  assert.equal(request.server.webdavUrl, 'http://localhost:6065/');
});

test('cancellation invalidates a pending connection and closes its late successful result', async () => {
  let resolve: (_result: unknown) => void = () => assert.fail('missing pending request');
  const h = harness((command) =>
    command === 'session_connect'
      ? new Promise((done) => {
          resolve = done;
        })
      : { ok: true },
  );
  const connecting = h.lifecycle.connectPane('b')();
  h.lifecycle.cancelConnectPane('b');
  resolve(CONNECTED);
  await connecting;
  assert.equal(h.tab.panes.b.status, 'idle');
  assert.deepEqual(h.refreshes, []);
  assert.deepEqual(
    h.calls.map((call) => call.command),
    ['session_connect', 'session_cancel_connect', 'session_disconnect'],
  );
});

test('locked vault exposes a retry that can complete after unlock', async () => {
  let locked = true;
  const h = harness((command) =>
    command !== 'session_connect'
      ? { ok: true }
      : locked
        ? { ok: false, errorCode: 'vaultLocked' }
        : CONNECTED,
  );
  await h.lifecycle.connectPane('b')();
  assert.equal(h.tab.panes.b.status, 'idle');
  assert.ok(h.retry());
  locked = false;
  await h.retry()!();
  assert.equal(h.tab.panes.b.status, 'connected');
});

test('disconnect invalidates requests, stops transfers before IPC and clears navigation state', async () => {
  const h = harness((command) => {
    if (command === 'session_disconnect') assert.deepEqual(h.events, ['stop:session']);
    return { ok: true };
  });
  h.tab.syncBrowsing = true;
  h.tab.panes.b.connectionId = 'session';
  h.tab.panes.b.history = ['/old'];
  h.tab.panes.b.future = ['/next'];
  await h.lifecycle.disconnectPane('b');
  assert.equal(h.requests.b, 1);
  assert.equal(h.tab.syncBrowsing, false);
  assert.deepEqual(h.tab.panes.b.history, []);
  assert.deepEqual(h.tab.panes.b.future, []);
  assert.equal(h.tab.panes.b.status, 'idle');
});

test('a previous validation error stays cleared throughout connection and first listing', async () => {
  let finish!: (_result: unknown) => void;
  const h = harness((command) =>
    command === 'session_connect'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : { ok: true },
  );
  h.tab.panes.b.errorMessage = 'The provided value is invalid.';
  h.tab.panes.b.status = 'error';
  const pending = h.lifecycle.connectPane('b')();
  assert.equal(h.tab.panes.b.errorMessage, '');
  finish(CONNECTED);
  await Promise.resolve();
  await Promise.resolve();
  await pending;
  assert.equal(h.tab.panes.b.status, 'connected');
  assert.equal(h.tab.panes.b.errorMessage, '');
});

for (const lateResult of [CONNECTED, { ok: false, errorCode: 'cancelled' }]) {
  test(
    'replacing a pending connection isolates its late ' +
      (lateResult === CONNECTED ? 'success' : 'cancellation'),
    async () => {
      const pending: ((_result: unknown) => void)[] = [];
      const h = harness((command) =>
        command === 'session_connect'
          ? new Promise((resolve) => {
              pending.push(resolve);
            })
          : { ok: true },
      );
      const first = h.lifecycle.connectPane('b', { ...h.tab.panes.b.form, host: 'first' })();
      const firstId = h.tab.panes.b.connectionId;
      const second = h.lifecycle.connectPane('b', { ...h.tab.panes.b.form, host: 'second' })();
      const secondId = h.tab.panes.b.connectionId;
      assert.notEqual(firstId, secondId);
      assert.ok(
        h.calls.some(
          (call) =>
            call.command === 'session_cancel_connect' && call.args?.connectionId === firstId,
        ),
      );
      pending[1]!(CONNECTED);
      await second;
      pending[0]!(lateResult);
      await first;
      assert.equal(h.tab.panes.b.status, 'connected');
      assert.equal(h.tab.panes.b.form.host, 'second');
      assert.equal(h.tab.panes.b.errorMessage, '');
      assert.equal(h.tab.panes.b.connectionId, secondId);
      assert.equal(
        h.calls.some(
          (call) => call.command === 'session_disconnect' && call.args?.connectionId === secondId,
        ),
        false,
      );
    },
  );
}

test('late first listing cannot overwrite a replacement connection', async () => {
  let finishListing!: (_result: CommandResult) => void;
  const h = harness(
    undefined,
    new Promise<CommandResult>((resolve) => {
      finishListing = resolve;
    }),
  );
  h.tab.panes.b.errorMessage = 'The provided value is invalid.';
  const first = h.lifecycle.connectPane('b')();
  while (h.refreshes.length === 0) await Promise.resolve();
  assert.deepEqual(h.listingErrors, ['']);
  const replacement = h.lifecycle.connectPane('b', {
    ...h.tab.panes.b.form,
    host: 'replacement',
  })();
  finishListing({ ok: false, errorCode: 'cancelled' });
  await first;
  assert.equal(h.tab.panes.b.errorMessage, '');
  await replacement;
});

test('editing a bookmark-filled form drops the bookmark caption along with its id', () => {
  const h = harness();
  h.tab.panes.b.siteLabel = 'SFTP';
  h.tab.panes.b.siteId = 'site-1';
  h.lifecycle.setPaneForm('b', {
    ...h.tab.panes.b.form,
    protocol: 'ftp',
    host: '127.0.0.1',
    port: '2131',
  });
  assert.equal(h.tab.panes.b.siteId, null);
  assert.equal(h.tab.panes.b.siteLabel, '');
});

test('a refused host key is answered by the backend window, then the connect is retried', async () => {
  const mismatch = { host: 'example.test', port: 22, expected: 'aaaa', actual: 'bbbb' };
  let attempts = 0;
  const h = harness((command) => {
    if (command !== 'session_connect') return { ok: true };
    attempts += 1;
    return attempts === 1 ? hostKeyUnconfirmed(mismatch) : CONNECTED;
  });
  await h.lifecycle.connectPane('b', { ...h.tab.panes.b.form, protocol: 'sftp' })();
  const trust = h.calls.find((call) => call.command === 'session_trust_host_key');
  assert.ok(trust, 'the backend was never asked to trust the key');
  // Exactly the four values the backend confirms and then writes.
  assert.deepEqual(JSON.parse(String(trust.args?.request)), mismatch);
  assert.equal(attempts, 2);
  // The retry is fired, not awaited, so let it settle before reading the pane.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.tab.panes.b.status, 'connected');
  assert.equal(h.tab.panes.b.errorMessage, '');
});

test('the connect retried after trusting a key keeps the bookmark and its saved password', async () => {
  const first = { host: '127.0.0.1', port: 2222, actual: 'bbbb' };
  let attempts = 0;
  const h = harness((command) => {
    if (command !== 'session_connect') return { ok: true };
    attempts += 1;
    return attempts === 1 ? hostKeyUnconfirmed(first) : CONNECTED;
  });
  // Opening a bookmark passes its pane in; the tab's state catches up later.
  const bookmark = { ...h.tab.panes.b, siteId: 'sftp-site' };
  assert.equal(h.tab.panes.b.siteId, null);
  await h.lifecycle.connectPane('b', { ...bookmark.form, protocol: 'sftp' }, bookmark, 'tab')();
  await new Promise((resolve) => setImmediate(resolve));
  const sites = h.calls
    .filter((call) => call.command === 'session_connect')
    .map((call) => call.args!.request);
  // The backend finds the saved password by the bookmark's id.
  assert.deepEqual(sites, [
    { kind: 'savedSite', siteId: 'sftp-site' },
    { kind: 'savedSite', siteId: 'sftp-site' },
  ]);
  assert.equal(h.tab.panes.b.status, 'connected');
});

test('a first sighting is trusted without an expected fingerprint, and a declined one stops', async () => {
  const first = { host: 'example.test', port: 22, actual: 'bbbb' };
  let attempts = 0;
  const h = harness((command) => {
    if (command === 'session_trust_host_key')
      return { ok: false, error: 'Operation was cancelled', errorCode: 'cancelled' };
    if (command !== 'session_connect') return { ok: true };
    attempts += 1;
    return hostKeyUnconfirmed(first);
  });
  await h.lifecycle.connectPane('b', { ...h.tab.panes.b.form, protocol: 'sftp' })();
  const trust = h.calls.find((call) => call.command === 'session_trust_host_key');
  assert.ok(trust);
  assert.deepEqual(JSON.parse(String(trust.args?.request)), first);
  // Declining is an answer, not a failure: no retry and nothing to report.
  assert.equal(attempts, 1);
  assert.equal(h.tab.panes.b.status, 'error');
  assert.equal(h.tab.panes.b.errorMessage, '');
});

test('a verified SSH fingerprint survives disconnect and is cleared when connection parameters change', async () => {
  const h = harness((command) =>
    command === 'session_connect'
      ? { outcome: 'connected', sshFingerprint: 'abcdef' }
      : { ok: true },
  );
  h.tab.panes.b.form = { ...h.tab.panes.b.form, protocol: 'sftp', host: 'example.org' };
  await h.lifecycle.connectPane('b')();
  assert.equal(h.tab.panes.b.sshFingerprint, 'abcdef');
  await h.lifecycle.disconnectPane('b');
  assert.equal(h.tab.panes.b.sshFingerprint, 'abcdef');
  for (const patch of [
    { host: 'other.example.org' },
    { port: '2222' },
    { protocol: 'ftp' as const },
  ]) {
    h.tab.panes.b.sshFingerprint = 'abcdef';
    h.lifecycle.setPaneForm('b', { ...h.tab.panes.b.form, ...patch });
    assert.equal(h.tab.panes.b.sshFingerprint, undefined);
  }
});

test('selecting another bookmark clears the previous fingerprint even if its address is invalid', () => {
  const h = harness();
  h.tab.panes.b.sshFingerprint = 'abcdef';
  h.lifecycle.siteConnectPane('b', {
    id: 'other',
    name: 'Other',
    protocol: 'webdav',
    webdavUrl: 'invalid',
  });
  assert.equal(h.tab.panes.b.siteId, 'other');
  assert.equal(h.tab.panes.b.sshFingerprint, undefined);
  assert.equal(h.tab.panes.b.status, 'error');
});

test('choosing a new server or the computer clears the previous fingerprint', () => {
  const h = harness();
  h.tab.panes.b.sshFingerprint = 'abcdef';
  h.lifecycle.startPaneConnect('b');
  assert.equal(h.tab.panes.b.sshFingerprint, undefined);
  h.tab.panes.b.sshFingerprint = 'abcdef';
  h.lifecycle.switchPaneToLocal('b');
  assert.equal(h.tab.panes.b.sshFingerprint, undefined);
});

test('superseded trustHostKey resolution does not reconnect or overwrite pane error', async () => {
  let resolveTrust!: (_result: unknown) => void;
  let connectCount = 0;
  const h = harness((command) => {
    if (command === 'session_connect') {
      connectCount += 1;
      return hostKeyUnconfirmed({ host: 'example.test', port: 22, actual: 'bbbb' });
    }
    if (command === 'session_trust_host_key') {
      return new Promise((done) => {
        resolveTrust = done;
      });
    }
    return { ok: true };
  });

  const pending = h.lifecycle.connectPane('b')();
  await new Promise<void>((resolve) => setImmediate(resolve));
  // User cancels or switches away while the host-key prompt is still open.
  h.lifecycle.cancelConnectPane('b');
  resolveTrust({ ok: true });
  await pending;

  assert.equal(connectCount, 1);
  assert.equal(h.tab.panes.b.status, 'idle');
});

test('manual Connect does not stop an active queue on the previous connection and adopts rows after drain', async () => {
  const { canRetryTransfer, getTransferRow, resetTransfersStoreForTests, setTransfersStore } =
    await import('../../../src/features/transfers/transferStore.ts');
  resetTransfersStoreForTests();
  try {
    const h = harness();
    h.tab.panes.b.form = {
      ...h.tab.panes.b.form,
      protocol: 'ftp',
      host: 'ftp.example.test',
      port: '',
      user: 'alice',
    };
    // First connect with empty port (normalizes to "21").
    await h.lifecycle.connectPane('b')();
    const firstId = h.tab.panes.b.connectionId!;
    assert.ok(firstId);

    // An upload is actively running on firstId.
    setTransfersStore({
      u1: {
        id: 'u1',
        name: 'file.bin',
        status: 'progress',
        bytes: 50,
        startedAt: 0,
        direction: 'up',
        protocol: 'ftp',
        connectionId: firstId,
        localFile: 'C:\\file.bin',
        remoteTarget: '/file.bin',
      },
    });

    // User clicks Connect again with explicit default port "21".
    h.tab.panes.b.form = { ...h.tab.panes.b.form, port: '21' };
    await h.lifecycle.connectPane('b')();
    const secondId = h.tab.panes.b.connectionId!;
    assert.notEqual(secondId, firstId);

    // The active queue on firstId was NOT stopped or disconnected.
    assert.deepEqual(h.events, []);
    assert.equal(
      h.calls.some(
        (call) => call.command === 'session_disconnect' && call.args?.connectionId === firstId,
      ),
      false,
    );

    // Once the transfer on firstId settles (even as error), firstId drains and its row moves to secondId.
    setTransfersStore((prev) => ({
      ...prev,
      u1: { ...prev.u1!, status: 'error', errorMessage: 'timed out' },
    }));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(
      h.calls.some(
        (call) => call.command === 'session_disconnect' && call.args?.connectionId === firstId,
      ),
      true,
    );
    const row = getTransferRow('u1')!;
    assert.equal(row.direction === 'up' ? row.connectionId : '', secondId);
    assert.equal(canRetryTransfer(row), true);
  } finally {
    resetTransfersStoreForTests();
  }
});
