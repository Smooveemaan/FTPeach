import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import {
  isDragOutTransferStarted,
  isFileEntry,
  isOpenWithProgress,
  isTransferProgress,
  isUpdaterStatus,
  normalizeCommandError,
  readyUnsubscribe,
} from '../../../src/platform/ipcContracts.ts';
import type {
  EventRegistrar,
  InvokeArgs,
  InvokeFn,
  InvokeResult,
  PayloadGuard,
} from '../../../src/platform/ipcContracts.ts';
import { createFilesystemApi } from '../../../src/platform/api/filesystem.ts';
import { createSessionApi } from '../../../src/platform/api/session.ts';
import { createSettingsApi } from '../../../src/platform/api/settings.ts';
import { createSitesApi } from '../../../src/platform/api/sites.ts';
import { createTransferApi } from '../../../src/platform/api/transfers.ts';
import { createTabsApi } from '../../../src/platform/api/tabs.ts';

test('recursive discard surfaces normalized cleanup failure with retained-path diagnostics', async () => {
  const invoke: InvokeFn = async () => ({
    ok: false,
    errorCode: 'cleanupIncomplete',
    error: 'Unverified objects were retained',
    diagnosticDetails: '[{"path":"/dst/a"}]',
  });
  const api = createTransferApi(invoke, () => () => readyUnsubscribe(() => {}));
  await assert.rejects(api.discardRecursive('attempt'), {
    code: 'cleanupIncomplete',
    message: 'Unverified objects were retained',
    details: '[{"path":"/dst/a"}]',
  });
});

test('a typed command error keeps its code and diagnostics; anything else is internal', () => {
  assert.deepEqual(
    normalizeCommandError({ code: 'timedOut', message: 'Timeout', details: 'socket 1' }),
    {
      code: 'timedOut',
      message: 'Timeout',
      details: 'socket 1',
    },
  );
  // The text is kept for the log, never read for a code.
  for (const untyped of [
    'Connection refused (os error 10061)',
    'Canceled by user',
    { code: 'somethingNew', message: 'From a newer backend' },
  ]) {
    assert.equal(normalizeCommandError(untyped).code, 'internal', JSON.stringify(untyped));
  }
});

test('validates event contracts before state receives them', () => {
  assert.equal(
    isTransferProgress({ id: '1', connectionId: 'c', status: 'progress', bytes: 2 }),
    true,
  );
  assert.equal(isTransferProgress({ id: '1', status: 'progress' }), false);
  assert.equal(
    isDragOutTransferStarted({
      id: 'd1',
      connectionId: 'c',
      protocol: 'sftp',
      name: 'a.bin',
      remoteFile: '/a.bin',
      total: 5,
    }),
    true,
  );
  assert.equal(
    isDragOutTransferStarted({
      id: 'd2',
      connectionId: 'c',
      protocol: 'sftp',
      name: 'a.bin',
      remoteFile: '/a.bin',
      localTarget: '/Users/me/Desktop/a.bin',
      total: 5,
    }),
    true,
  );
  assert.equal(
    isDragOutTransferStarted({
      id: 'd3',
      connectionId: 'c',
      protocol: 'sftp',
      name: 'a.bin',
      remoteFile: '/a.bin',
      localTarget: 42,
    }),
    false,
    'localTarget must be a string when supplied',
  );
  assert.equal(
    isDragOutTransferStarted({ id: 'd1', connectionId: 'c', protocol: 'sftp', name: 'a.bin' }),
    false,
    'remoteFile is required',
  );
  assert.equal(
    isDragOutTransferStarted({
      id: 'd1',
      connectionId: 'c',
      protocol: 'gopher',
      name: 'a.bin',
      remoteFile: '/a.bin',
    }),
    false,
    'an unknown protocol must not reach the transfer store',
  );
  assert.equal(isOpenWithProgress({ id: '1', connectionId: 'c', bytes: 1, total: 2 }), true);
  assert.equal(isUpdaterStatus({ state: 'downloaded', version: '1.2.3' }), true);
  assert.equal(isUpdaterStatus({ state: 'available', version: '1.2.3' }), true);
  assert.equal(isUpdaterStatus({ state: 'available' }), false);
  assert.equal(isUpdaterStatus({ state: 'downloading', version: '1.2.3', percent: 50 }), true);
  assert.equal(isUpdaterStatus({ state: 'error', message: 'network failed' }), true);
  assert.equal(isUpdaterStatus({ state: 'store-managed' }), true);
  assert.equal(isUpdaterStatus({ state: 'downloading', progress: 50 }), false);
  assert.equal(isUpdaterStatus({ state: 'surprise' }), false);
});

test('domain APIs preserve command names and camelCase argument contracts', async () => {
  const calls: Array<{ command: string; args?: InvokeArgs | undefined }> = [];
  const invoke: InvokeFn = async (command, args) => {
    calls.push({ command, args });
    return { ok: true } as const;
  };
  const eventValidators = new Map<string, (_value: unknown) => boolean>();
  const onEvent: EventRegistrar = <T = unknown>(
    name: string,
    validate: PayloadGuard<T> = (_value: unknown): _value is T => true,
  ) => {
    eventValidators.set(name, validate);
    return () => readyUnsubscribe(() => {});
  };
  const session = createSessionApi(invoke);
  const transfer = createTransferApi(invoke, onEvent);
  const sites = createSitesApi(invoke);
  const settings = createSettingsApi(invoke);
  const tabs = createTabsApi(invoke);
  const filesystem = createFilesystemApi(invoke, onEvent);

  await session.rename('connection-1', '/old', '/new', false);
  await transfer.cancelRemoteCopy('source-1', 'target-1', 'transfer-1');
  await sites.applyLayout([{ id: 'site-1', parentId: 'folder-1' }]);
  await settings.set({ concurrency: 4 });
  await tabs.clear();
  await filesystem.watchDirectories(['/work', '/destination']);

  assert.deepEqual(calls, [
    {
      command: 'session_rename',
      args: { connectionId: 'connection-1', oldPath: '/old', newPath: '/new', overwrite: false },
    },
    {
      command: 'transfer_cancel_remote_copy',
      args: {
        sourceConnectionId: 'source-1',
        targetConnectionId: 'target-1',
        transferId: 'transfer-1',
      },
    },
    {
      command: 'sites_apply_layout',
      args: { layout: [{ id: 'site-1', parentId: 'folder-1' }] },
    },
    { command: 'settings_set', args: { patch: { concurrency: 4 } } },
    { command: 'tabs_clear', args: undefined },
    { command: 'fs_watch_directories', args: { paths: ['/work', '/destination'] } },
  ]);
  const validateProgress = eventValidators.get('transfer:progress');
  assert.ok(validateProgress);
  assert.equal(validateProgress({ id: '1', connectionId: 'c', status: 'done' }), true);
  const validateDirectory = eventValidators.get('fs:directoryChanged');
  assert.ok(validateDirectory);
  assert.equal(validateDirectory('/work'), true);
  for (const invalid of [null, 42, {}, 'relative']) assert.equal(validateDirectory(invalid), false);
});

test('security settings go through their own confirmed command before the rest', async () => {
  const calls: Array<{ command: string; args?: InvokeArgs | undefined }> = [];
  let refuse = false;
  const invoke: InvokeFn = async (command, args) => {
    calls.push({ command, args });
    return command === 'settings_set_security' && refuse
      ? { ok: false, error: 'Operation was cancelled', errorCode: 'cancelled' }
      : ({ ok: true } as const);
  };
  const settings = createSettingsApi(invoke);

  await settings.set({ theme: 'dark', showSecurityConfirmations: false, vaultAutoLockMinutes: 0 });
  assert.deepEqual(calls, [
    {
      command: 'settings_set_security',
      args: { patch: { showSecurityConfirmations: false, vaultAutoLockMinutes: 0 } },
    },
    { command: 'settings_set', args: { patch: { theme: 'dark' } } },
  ]);

  calls.length = 0;
  refuse = true;
  const result = await settings.set({ theme: 'light', showSecurityConfirmations: false });
  assert.equal(result.ok, false);
  assert.deepEqual(
    calls.map((call) => call.command),
    ['settings_set_security'],
  );
});

test('a protection relaxed with the user watching is saved on the grant it was confirmed with', async () => {
  const calls: Array<{ command: string; args?: InvokeArgs | undefined }> = [];
  const invoke: InvokeFn = async (command, args) => {
    calls.push({ command, args });
    return { ok: true } as const;
  };
  const authorize = mock.fn(async () => 'granted-token');
  const settings = createSettingsApi(invoke, authorize);

  assert.deepEqual(await settings.confirmSecurityChange({ showSecurityConfirmations: false }), {
    ok: true,
  });
  assert.deepEqual(authorize.mock.calls[0]?.arguments, [
    'settings_set_security',
    '{"showSecurityConfirmations":false}',
  ]);

  // The confirmed change is applied on its own grant, ahead of the protected
  // settings that were not confirmed — applying those first withdraws it.
  await settings.set({
    theme: 'dark',
    showSecurityConfirmations: false,
    vaultAutoLockMinutes: 0,
  });
  assert.deepEqual(calls, [
    {
      command: 'settings_set_security',
      args: {
        patch: { showSecurityConfirmations: false },
        authorizationToken: 'granted-token',
      },
    },
    { command: 'settings_set_security', args: { patch: { vaultAutoLockMinutes: 0 } } },
    { command: 'settings_set', args: { patch: { theme: 'dark' } } },
  ]);

  // The grant is one save only, and a confirmation the user never saved is
  // forgotten rather than spent on a later change.
  calls.length = 0;
  await settings.set({ showSecurityConfirmations: false });
  assert.deepEqual(calls, [
    { command: 'settings_set_security', args: { patch: { showSecurityConfirmations: false } } },
    { command: 'settings_set', args: { patch: {} } },
  ]);

  calls.length = 0;
  await settings.confirmSecurityChange({ showSecurityConfirmations: false });
  settings.releaseSecurityChange();
  await settings.set({ showSecurityConfirmations: false });
  assert.deepEqual(calls, [
    { command: 'settings_set_security', args: { patch: { showSecurityConfirmations: false } } },
    { command: 'settings_set', args: { patch: {} } },
  ]);
});

test('confirming two security switches keeps both grants and saves them together', async () => {
  const calls: Array<{ command: string; args?: InvokeArgs | undefined }> = [];
  const invoke: InvokeFn = async (command, args) => {
    calls.push({ command, args });
    return { ok: true } as const;
  };
  let nextToken = 0;
  let declineNext = false;
  const authorize = mock.fn(async () => {
    if (declineNext) {
      declineNext = false;
      throw { code: 'cancelled', message: 'Operation was cancelled' };
    }
    return `token-${++nextToken}`;
  });
  const settings = createSettingsApi(invoke, authorize);

  assert.deepEqual(await settings.confirmSecurityChange({ showSecurityConfirmations: false }), {
    ok: true,
  });
  assert.deepEqual(await settings.confirmSecurityChange({ strictHostKeyCheck: false }), {
    ok: true,
  });

  await settings.set({
    showSecurityConfirmations: false,
    strictHostKeyCheck: false,
  });
  assert.deepEqual(calls, [
    {
      command: 'settings_set_security',
      args: {
        patch: { showSecurityConfirmations: false, strictHostKeyCheck: false },
        authorizationToken: 'token-1',
        extraAuthorizationTokens: ['token-2'],
      },
    },
    { command: 'settings_set', args: { patch: {} } },
  ]);

  // Cancelling a second switch or re-enabling one switch keeps the other's grant.
  calls.length = 0;
  await settings.confirmSecurityChange({ showSecurityConfirmations: false });
  declineNext = true;
  assert.equal(
    (await settings.confirmSecurityChange({ strictHostKeyCheck: false })).errorCode,
    'cancelled',
  );
  await settings.confirmSecurityChange({ strictHostKeyCheck: false });
  settings.releaseSecurityChange('showSecurityConfirmations');
  await settings.set({ strictHostKeyCheck: false });
  assert.deepEqual(calls, [
    {
      command: 'settings_set_security',
      args: {
        patch: { strictHostKeyCheck: false },
        authorizationToken: 'token-4',
      },
    },
    { command: 'settings_set', args: { patch: {} } },
  ]);
});

test('expired multi-grant save falls through cleanly and release discards in-flight grants', async () => {
  const calls: Array<{ command: string; args?: InvokeArgs | undefined }> = [];
  const invoke: InvokeFn = async (command, args) => {
    calls.push({ command, args });
    if (command === 'settings_set_security' && args?.authorizationToken) {
      return { ok: false, error: 'Denied', errorCode: 'permissionDenied' } as const;
    }
    return { ok: true } as const;
  };
  let resolvePending!: (_token: string) => void;
  let seq = 0;
  const authorize = mock.fn(async () => {
    seq += 1;
    if (seq === 3) {
      return await new Promise<string>((resolve) => {
        resolvePending = resolve;
      });
    }
    return `tok-${seq}`;
  });
  const settings = createSettingsApi(invoke, authorize);

  await settings.confirmSecurityChange({ showSecurityConfirmations: false });
  await settings.confirmSecurityChange({ strictHostKeyCheck: false });
  await settings.set({ showSecurityConfirmations: false, strictHostKeyCheck: false });
  assert.deepEqual(calls, [
    {
      command: 'settings_set_security',
      args: {
        patch: { showSecurityConfirmations: false, strictHostKeyCheck: false },
        authorizationToken: 'tok-1',
        extraAuthorizationTokens: ['tok-2'],
      },
    },
    {
      command: 'settings_set_security',
      args: { patch: { showSecurityConfirmations: false, strictHostKeyCheck: false } },
    },
    { command: 'settings_set', args: { patch: {} } },
  ]);

  // Discarding the dialog while a confirmation is still open ignores its late token.
  calls.length = 0;
  const inflight = settings.confirmSecurityChange({ showSecurityConfirmations: false });
  settings.releaseSecurityChange();
  resolvePending('late-token');
  await inflight;
  await settings.set({ showSecurityConfirmations: false });
  assert.deepEqual(calls, [
    { command: 'settings_set_security', args: { patch: { showSecurityConfirmations: false } } },
    { command: 'settings_set', args: { patch: {} } },
  ]);
});

test('a declined confirmation is reported as a cancellation and grants nothing', async () => {
  const calls: string[] = [];
  const invoke: InvokeFn = async (command) => {
    calls.push(command);
    return { ok: true } as const;
  };
  const settings = createSettingsApi(invoke, async () => {
    throw { code: 'cancelled', message: 'Operation was cancelled' };
  });

  const confirmation = await settings.confirmSecurityChange({ showSecurityConfirmations: false });
  assert.equal(confirmation.ok, false);
  assert.equal(confirmation.errorCode, 'cancelled');

  await settings.set({ showSecurityConfirmations: false });
  assert.deepEqual(calls, ['settings_set_security', 'settings_set']);
});

test('switching the proxy off travels with its address, so both are judged together', async () => {
  const calls: Array<{ command: string; args?: InvokeArgs | undefined }> = [];
  const invoke: InvokeFn = async (command, args) => {
    calls.push({ command, args });
    return { ok: true } as const;
  };
  const proxy = { proxyEnabled: false, proxyType: 'socks5', proxyHost: '', proxyPort: 1080 };
  await createSettingsApi(invoke).set({ ...proxy, theme: 'dark' });
  assert.deepEqual(calls, [
    { command: 'settings_set_security', args: { patch: proxy } },
    { command: 'settings_set', args: { patch: { theme: 'dark' } } },
  ]);
});

/**
 * Command responses used to be asserted into their declared type, so a backend
 * that answered with the wrong shape produced a value that merely claimed to be
 * one. These cases pin the behaviour that replaced the assertion: an
 * unrecognised response never reaches application code as if it were valid.
 */
test('a malformed command response is reduced to a reportable failure', async () => {
  const respondWith =
    (value: unknown): InvokeFn =>
    async <T>() =>
      value as InvokeResult<T>;

  const listedGarbage = await createSessionApi(respondWith({ entries: 'not-an-array' })).list(
    'c1',
    '/pub',
  );
  assert.equal(listedGarbage.ok, false, 'a listing that is not an array must not reach the pane');
  assert.deepEqual(listedGarbage.entries, []);
  assert.match(String(listedGarbage.error), /session_list/);

  const listedWrongEntries = await createSessionApi(respondWith([{ size: 12 }])).list('c1', '/pub');
  assert.equal(listedWrongEntries.ok, false, 'an entry without a name is not a FileEntry');

  for (const bad of [
    { name: 'a.txt' },
    { name: '', isDirectory: false },
    { name: 'a.txt', isDirectory: 'no' },
    { name: 'a.txt', isDirectory: false, size: -1 },
    { name: 'a.txt', isDirectory: false, size: Number.NaN },
    { name: 'a.txt', isDirectory: false, size: Number.POSITIVE_INFINITY },
    { name: 'a.txt', isDirectory: false, size: '12' },
    { name: 'a.txt', isDirectory: false, modifiedAt: {} },
    { name: 'a.txt', isDirectory: false, permissions: 644 },
  ]) {
    const remote = await createSessionApi(respondWith([bad])).list('c1', '/pub');
    assert.equal(remote.ok, false, `remote entry ${JSON.stringify(bad)} must be refused`);
    const local = await createFilesystemApi(
      respondWith({ path: 'C:\\', entries: [bad] }),
      () => () => readyUnsubscribe(() => {}),
    ).list('C:\\');
    assert.equal(local.ok, false, `local entry ${JSON.stringify(bad)} must be refused`);
  }

  const listedFine = await createSessionApi(
    respondWith([
      { name: 'a.txt', isDirectory: false, size: 0, modifiedAt: null, permissions: null },
      { name: 'dir', isDirectory: true, size: 4096, modifiedAt: '2026-01-01T00:00:00Z' },
    ]),
  ).list('c1', '/pub');
  assert.equal(listedFine.ok, true);
  assert.equal(listedFine.entries.length, 2);

  // The failure the backend actually reported has to survive the check: a
  // rejected response is malformed against the success contract, but its error
  // is the thing worth showing.
  const refused = await createSessionApi(
    respondWith({
      ok: false,
      error: 'Connection refused (os error 10061)',
      errorCode: 'connectionRefused',
    }),
  ).list('c1', '/pub');
  assert.equal(refused.ok, false);
  assert.equal(refused.errorCode, 'connectionRefused');
  assert.equal(refused.error, 'Connection refused (os error 10061)');
});

test('command responses that carry no outcome fall back instead of being asserted', async () => {
  const respondWith =
    (value: unknown): InvokeFn =>
    async <T>() =>
      value as InvokeResult<T>;

  // `fs_homedir` used to be asserted to `string`, so a failed call handed the
  // pane a CommandResult object to navigate to.
  assert.equal(
    await createFilesystemApi(
      respondWith({ ok: false, error: 'x' }),
      () => () => readyUnsubscribe(() => {}),
    ).homedir(),
    null,
  );
  assert.equal(
    await createFilesystemApi(
      respondWith('C:\\Users\\dev'),
      () => () => readyUnsubscribe(() => {}),
    ).homedir(),
    'C:\\Users\\dev',
  );
  assert.equal(
    await createFilesystemApi(respondWith(''), () => () => readyUnsubscribe(() => {})).homedir(),
    null,
  );

  assert.deepEqual(
    await createFilesystemApi(
      respondWith({ nope: 1 }),
      () => () => readyUnsubscribe(() => {}),
    ).drives(),
    [],
  );
  assert.deepEqual(
    await createFilesystemApi(
      respondWith([{ path: 'C:', label: 'System' }]),
      () => () => readyUnsubscribe(() => {}),
    ).drives(),
    [{ path: 'C:', label: 'System' }],
  );
  assert.equal(
    await createFilesystemApi(respondWith('yes'), () => () => readyUnsubscribe(() => {})).isDir(
      'C:',
    ),
    false,
  );
  assert.equal(
    await createFilesystemApi(
      respondWith(null),
      () => () => readyUnsubscribe(() => {}),
    ).selectKeyFile(),
    null,
  );
  assert.equal(
    await createFilesystemApi(
      respondWith({ path: 'k' }),
      () => () => readyUnsubscribe(() => {}),
    ).selectKeyFile(),
    null,
  );

  const settings = createSettingsApi(respondWith({ recentSiteIds: [7] }));
  assert.deepEqual(await settings.get(), {}, 'a recentSiteIds of numbers is not AppSettings');
  assert.deepEqual(
    await createSettingsApi(respondWith({ recentSiteIds: ['s1'], theme: 'dark' })).get(),
    { recentSiteIds: ['s1'], theme: 'dark' },
  );

  const tabs = createTabsApi(respondWith({ tabs: [{ panes: { a: { kind: 'ftp' } } }] }));
  assert.deepEqual(await tabs.get(), {}, 'an unknown pane kind must not restore a tab');
  assert.deepEqual(await createTabsApi(respondWith('tabs')).get(), {});
  // The store writes a null active tab when the one it named is gone.
  const emptySession = { activeTabId: null, tabs: [] };
  assert.deepEqual(await createTabsApi(respondWith(emptySession)).get(), emptySession);

  const mutation = await createSitesApi(respondWith({ id: 'site-1' })).save({ id: 'site-1' });
  assert.equal(mutation.ok, false, 'a response without an outcome is not a successful save');
  assert.match(String(mutation.error), /sites_save/);
});

test('a write that answers with nothing is a success, and a refusal stays one', async () => {
  const respondWith =
    (value: unknown): InvokeFn =>
    async <T>() =>
      value as InvokeResult<T>;

  // `tabs_set` and `tabs_clear` answer with nothing at all when they worked, so
  // the absence of an envelope is the success case and must not be reported as
  // an unrecognised shape.
  assert.deepEqual(await createTabsApi(respondWith(null)).set({ tabs: [] }), { ok: true });
  assert.deepEqual(await createTabsApi(respondWith(undefined)).clear(), { ok: true });

  const refused = await createTabsApi(
    respondWith({
      ok: false,
      error: 'Access is denied (os error 5)',
      errorCode: 'permissionDenied',
    }),
  ).set({ tabs: [] });
  assert.equal(refused.ok, false, 'a refused write must not pass for a stored session');
  assert.equal(refused.errorCode, 'permissionDenied');
  assert.equal(refused.error, 'Access is denied (os error 5)');

  const clearRefused = await createTabsApi(
    respondWith({ ok: false, errorCode: 'storageFull', error: 'The disk is full' }),
  ).clear();
  assert.equal(clearRefused.ok, false);
  assert.equal(clearRefused.errorCode, 'storageFull');
});

test('opening a local path follows backend classification including extensionless programs', async () => {
  const commands: string[] = [];
  const executablePaths = new Set(['/usr/bin/editor', '/Downloads/setup.AppImage', '/notes.txt']);
  const api = createFilesystemApi(
    async <T>(command: string, args?: InvokeArgs) => {
      if (command === 'fs_is_executable')
        return executablePaths.has(String(args?.localPath)) as InvokeResult<T>;
      commands.push(command);
      return { ok: true };
    },
    () => () => readyUnsubscribe(() => {}),
  );
  for (const path of [
    '/usr/bin/editor',
    '/Downloads/setup.AppImage',
    '/notes.txt',
    '/report.pdf',
    '/README',
    '/dir.AppImage/README',
  ])
    await api.openPath(path);
  assert.deepEqual(commands, [
    'fs_execute_path',
    'fs_execute_path',
    'fs_execute_path',
    'fs_open_document',
    'fs_open_document',
    'fs_open_document',
  ]);
});

test('local Open with names the file, application and native chooser explicitly', async () => {
  const calls: [string, InvokeArgs | undefined][] = [];
  const api = createFilesystemApi(
    async <T>(command: string, args?: InvokeArgs) => {
      calls.push([command, args]);
      return { ok: true } as InvokeResult<T>;
    },
    () => () => readyUnsubscribe(() => {}),
  );
  await api.openWith('/notes.txt', '/apps/editor');
  await api.openWith('/notes.txt', undefined, true);
  assert.deepEqual(calls, [
    ['fs_open_with', { localPath: '/notes.txt', application: '/apps/editor', choose: false }],
    ['fs_open_with', { localPath: '/notes.txt', application: undefined, choose: true }],
  ]);
});

test('failed or malformed executable classification never launches a path', async () => {
  for (const response of [{ ok: false, errorCode: 'permissionDenied' }, null, 'true', {}]) {
    const commands: string[] = [];
    const api = createFilesystemApi(
      async <T>(command: string) => {
        commands.push(command);
        return response as InvokeResult<T>;
      },
      () => () => readyUnsubscribe(() => {}),
    );
    const result = await api.openPath('/unapproved');
    assert.equal(result.ok, false);
    assert.deepEqual(commands, ['fs_is_executable']);
  }
});

test('recursive local move passes display locale and preserves authorization errorCode', async () => {
  const prevDocument = globalThis.document;
  (globalThis as unknown as { document: { documentElement: { lang: string } } }).document = {
    documentElement: { lang: 'ru' },
  };
  try {
    const calls: { command: string; args: unknown }[] = [];
    const invoke: InvokeFn = async (command, args) => {
      calls.push({ command, args });
      return { ok: false, errorCode: 'cancelled', error: 'Cancelled' };
    };
    const transfer = createTransferApi(invoke, () => () => readyUnsubscribe(() => {}));
    const report = await transfer.recursive({
      id: 'rec-1',
      source: { kind: 'local', path: 'C:\\src' },
      target: { kind: 'remote', path: '/dst', connectionId: 'c1' },
      moving: true,
      overwrite: false,
    });
    assert.deepEqual(calls, [
      {
        command: 'plugin:sensitive|authorize_sensitive',
        args: { operation: 'fs_delete', target: 'C:\\src', locale: 'ru' },
      },
    ]);
    assert.equal(report.ok, false);
    assert.equal(report.errors[0]?.code, 'cancelled');
  } finally {
    if (prevDocument === undefined) {
      delete (globalThis as unknown as { document?: unknown }).document;
    } else {
      globalThis.document = prevDocument;
    }
  }
});

test('isFileEntry validates optional addedAt timestamps', () => {
  const base = { name: 'photo.jpg', isDirectory: false, size: 12 };
  assert.equal(isFileEntry(base), true);
  assert.equal(isFileEntry({ ...base, addedAt: '2026-12-20T01:00:00Z' }), true);
  assert.equal(isFileEntry({ ...base, addedAt: 1_766_192_400_000 }), true);
  assert.equal(isFileEntry({ ...base, addedAt: null }), true);
  assert.equal(isFileEntry({ ...base, addedAt: true }), false);
  assert.equal(isFileEntry({ ...base, addedAt: {} }), false);
});
