import assert from 'node:assert/strict';
import test from 'node:test';
import { createSettingPersister } from '../../../src/platform/persistSetting.ts';

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
type Result = { ok: boolean; error?: string };

function harness() {
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>();
  const calls: {
    patch: Record<string, unknown>;
    resolve: (_result: Result) => void;
    reject: (_error: unknown) => void;
  }[] = [];
  const errors: unknown[] = [];
  const withdrawn: unknown[] = [];
  let id = 0;
  const persist = createSettingPersister({
    schedule: (callback) => {
      const token = ++id as unknown as ReturnType<typeof setTimeout>;
      timers.set(token, callback);
      return token;
    },
    cancel: (timer) => {
      timers.delete(timer);
    },
    write: (patch) =>
      new Promise<Result>((resolve, reject) => {
        calls.push({ patch, resolve, reject });
      }),
    report: (error) => {
      errors.push(error);
    },
    withdraw: (error) => {
      withdrawn.push(error);
    },
  });
  const tick = () => {
    const callbacks = [...timers.values()];
    timers.clear();
    callbacks.forEach((callback) => callback());
  };
  return { persist, calls, errors, withdrawn, timers, tick };
}

test('settings coalesce rapid changes with the latest value and serialize in-flight writes', async () => {
  const h = harness();
  h.persist({ theme: 'dark', width: 100 });
  h.persist({ width: 120 });
  assert.equal(h.timers.size, 1);
  assert.equal(h.calls.length, 0);
  h.tick();
  assert.deepEqual(h.calls[0]!.patch, { theme: 'dark', width: 120 });
  h.persist({ width: 140 });
  h.tick();
  h.persist({ width: 160, hidden: true });
  assert.equal(h.calls.length, 1);
  h.calls[0]!.resolve({ ok: true });
  await settle();
  assert.deepEqual(h.calls[1]!.patch, { width: 160, hidden: true });
  h.calls[1]!.resolve({ ok: true });
  await settle();
  h.tick();
  assert.equal(h.calls.length, 2);
});

test('failed responses and rejected writes report once and do not block later revisions', async () => {
  for (const rejects of [false, true]) {
    const h = harness();
    h.persist({ value: 1 });
    h.tick();
    h.persist({ value: 2 });
    if (rejects) h.calls[0]!.reject(new Error('offline'));
    else h.calls[0]!.resolve({ ok: false, error: 'offline' });
    await settle();
    assert.equal(h.errors.length, 1);
    assert.deepEqual(h.calls[1]!.patch, { value: 2 });
    h.calls[1]!.resolve({ ok: true });
    await settle();
    h.tick();
    assert.equal(h.calls.length, 2);
  }
});

test('shutdown flush cancels debounce and waits through a slow older revision', async () => {
  const h = harness();
  h.persist({ width: 1 });
  const first = h.persist.flush();
  assert.equal(h.timers.size, 0);
  h.persist({ width: 2 });
  let settled = false;
  const closing = h.persist.flush().then(() => {
    settled = true;
  });
  await settle();
  assert.equal(settled, false);
  h.calls[0]!.resolve({ ok: true });
  await settle();
  assert.deepEqual(h.calls[1]!.patch, { width: 2 });
  assert.equal(settled, false);
  h.calls[1]!.resolve({ ok: true });
  await Promise.all([first, closing]);
  assert.deepEqual(h.persist.status(), { pending: false, writing: false });
});

test('a failed flush retains the patch for an explicit retry', async () => {
  const h = harness();
  h.persist({ width: 42 });
  const failed = assert.rejects(h.persist.flush());
  h.calls[0]!.reject(new Error('disk unavailable'));
  await failed;
  assert.equal(h.persist.status().pending, true);
  const retry = h.persist.flush();
  assert.deepEqual(h.calls[1]!.patch, { width: 42 });
  h.calls[1]!.resolve({ ok: true });
  await retry;
  assert.equal(h.persist.status().pending, false);
});

test('a refused save is reported, and taken back once a later save works', async () => {
  const h = harness();
  h.persist({ theme: 'light' });
  h.tick();
  h.calls[0]!.resolve({ ok: false, error: 'D:/FTPeach data' });
  await settle();
  assert.equal(h.errors.length, 1);
  assert.deepEqual(h.withdrawn, []);

  h.persist({ paneOrientation: 'vertical' });
  h.tick();
  // The failed change goes out again with the new one.
  assert.deepEqual(h.calls[1]!.patch, { theme: 'light', paneOrientation: 'vertical' });
  h.calls[1]!.resolve({ ok: true });
  await settle();
  assert.deepEqual(h.withdrawn, h.errors);
});

test('closeToTray and minimizeToTray flush immediately without waiting for the debounce timer', async () => {
  for (const key of ['closeToTray', 'minimizeToTray'] as const) {
    const h = harness();
    h.persist({ theme: 'dark' });
    assert.equal(h.timers.size, 1);
    assert.equal(h.calls.length, 0);

    h.persist({ [key]: true });
    assert.equal(h.timers.size, 0);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0]!.patch, { theme: 'dark', [key]: true });

    // A second toggle while the first write is still in flight drains immediately afterwards.
    h.persist({ [key]: false });
    assert.equal(h.timers.size, 0);
    h.calls[0]!.resolve({ ok: true });
    await settle();
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.calls[1]!.patch, { [key]: false });
    h.calls[1]!.resolve({ ok: true });
    await settle();
    assert.deepEqual(h.persist.status(), { pending: false, writing: false });
  }
});
