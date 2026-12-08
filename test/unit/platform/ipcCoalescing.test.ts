import assert from 'node:assert/strict';
import test from 'node:test';
import type { InvokeFn, InvokeResult } from '../../../src/platform/ipcContracts.ts';
import { createSettingsApi } from '../../../src/platform/api/settings.ts';
import { createSitesApi } from '../../../src/platform/api/sites.ts';

function deferred<T>() {
  let resolve!: (_value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test('settings.get coalesces concurrent reads, re-fetches after settling, and invalidates on set or epoch bump', async () => {
  const pending: Array<ReturnType<typeof deferred<unknown>>> = [];
  const commands: string[] = [];
  let epoch = 0;
  const invoke: InvokeFn = <T>(command: string): Promise<InvokeResult<T>> => {
    commands.push(command);
    if (command === 'settings_get') {
      const gate = deferred<unknown>();
      pending.push(gate);
      return gate.promise as Promise<InvokeResult<T>>;
    }
    return Promise.resolve({ theme: 'light' } as InvokeResult<T>);
  };

  const api = createSettingsApi(invoke, undefined, undefined, () => epoch);
  const first = api.get();
  const second = api.get();
  assert.equal(commands.length, 1);
  pending[0]!.resolve({ theme: 'dark' });
  assert.deepEqual(await Promise.all([first, second]), [{ theme: 'dark' }, { theme: 'dark' }]);

  const third = api.get();
  assert.equal(commands.length, 2);
  const write = api.set({ theme: 'light' });
  const fourth = api.get();
  epoch += 1;
  const fifth = api.get();
  assert.deepEqual(commands, [
    'settings_get',
    'settings_get',
    'settings_set',
    'settings_get',
    'settings_get',
  ]);
  pending[1]!.resolve({ theme: 'dark' });
  pending[2]!.resolve({ theme: 'light' });
  pending[3]!.resolve({ theme: 'system' });
  await write;
  assert.deepEqual(await third, { theme: 'dark' });
  assert.deepEqual(await fourth, { theme: 'light' });
  assert.deepEqual(await fifth, { theme: 'system' });
});

test('sites.list coalesces concurrent reads, re-fetches after settling, and invalidates on writes or epoch bump', async () => {
  const pending: Array<ReturnType<typeof deferred<unknown>>> = [];
  const commands: string[] = [];
  let epoch = 0;
  const invoke: InvokeFn = <T>(command: string): Promise<InvokeResult<T>> => {
    commands.push(command);
    if (command === 'sites_list') {
      const gate = deferred<unknown>();
      pending.push(gate);
      return gate.promise as Promise<InvokeResult<T>>;
    }
    if (command === 'sites_save') {
      return Promise.resolve({ id: 'site-2', secretNotPersisted: false } as InvokeResult<T>);
    }
    return Promise.resolve(undefined as InvokeResult<T>);
  };

  const api = createSitesApi(invoke, () => epoch);
  const first = api.list();
  const second = api.list();
  assert.equal(commands.length, 1);
  pending[0]!.resolve([{ id: 'site-1' }]);
  assert.deepEqual(await Promise.all([first, second]), [[{ id: 'site-1' }], [{ id: 'site-1' }]]);

  const third = api.list();
  const save = api.save({ id: 'site-2' });
  const fourth = api.list();
  epoch += 1;
  const fifth = api.list();
  assert.deepEqual(commands, [
    'sites_list',
    'sites_list',
    'sites_save',
    'sites_list',
    'sites_list',
  ]);
  pending[1]!.resolve([{ id: 'site-1' }]);
  pending[2]!.resolve([{ id: 'site-1' }, { id: 'site-2' }]);
  pending[3]!.resolve([{ id: 'site-3' }]);
  await save;
  assert.deepEqual(await third, [{ id: 'site-1' }]);
  assert.deepEqual(await fourth, [{ id: 'site-1' }, { id: 'site-2' }]);
  assert.deepEqual(await fifth, [{ id: 'site-3' }]);
});
