import { useState } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { makePane, makeTab } from '../../../src/features/file-browser/panes/paneModel.ts';
import type { TabState } from '../../../src/features/file-browser/panes/paneModel.ts';
import { usePaneSessionPersistence } from '../../../src/features/file-browser/panes/usePaneSessionPersistence.ts';
import { createTabsApi } from '../../../src/platform/api/tabs.ts';
import type { InvokeArgs, InvokeFn, InvokeResult } from '../../../src/platform/ipcContracts.ts';
import { setAsyncFailureSink } from '../../../src/shared/asyncFailure.ts';
import { flushShutdownState } from '../../../src/platform/shutdownPersistence.ts';

type Handler = (_args: InvokeArgs | undefined) => unknown;

const DISK_FULL = { ok: false, error: 'The disk is full', errorCode: 'storageFull' };

/**
 * The tabs namespace is the real one over a stubbed transport, so the test sees
 * whatever the shipped API does with a backend answer -- which is the whole
 * point here: a write that fails must not read as a write that worked.
 */
function installApi(handlers: Record<string, Handler>) {
  const calls: Array<{ command: string; args: InvokeArgs | undefined }> = [];
  const invoke: InvokeFn = async <T,>(command: string, args?: InvokeArgs) => {
    calls.push({ command, args });
    return (command in handlers ? handlers[command]!(args) : undefined) as InvokeResult<T>;
  };
  window.api = {
    tabs: createTabsApi(invoke),
    sites: { list: async () => [] },
    settings: { get: async () => ({ saveSessionOnExit: true }) },
  } as unknown as Window['api'];
  return calls;
}

interface HarnessProps {
  tabs: TabState[];
  saveSessionOnExit: boolean;
}

function renderPersistence(initialProps: HarnessProps) {
  return renderHook(
    ({ tabs, saveSessionOnExit }: HarnessProps) =>
      usePaneSessionPersistence({
        tabs,
        activeTabId: tabs[0]!.id,
        setTabs: vi.fn(),
        setActiveTabId: vi.fn(),
        panes: tabs[0]!.panes,
        saveSessionOnExit,
        refreshPane: async () => undefined,
        connectPane: () => async () => undefined,
      }),
    { initialProps },
  );
}

const named = (name: string): TabState[] => {
  const tab = makeTab('tab-1');
  return [{ ...tab, name }];
};

describe('pane session persistence', () => {
  let failures: unknown[];
  let releaseSink: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    failures = [];
    releaseSink = setAsyncFailureSink((error) => failures.push(error));
  });

  afterEach(() => {
    releaseSink();
    vi.useRealTimers();
  });

  const messages = () =>
    failures.map((failure) =>
      typeof failure === 'object' && failure !== null && 'message' in failure
        ? String((failure as { message?: unknown }).message)
        : String(failure),
    );

  test('immediate shutdown saves the latest tabs without waiting for debounce', async () => {
    const calls = installApi({ tabs_get: () => ({}), tabs_set: () => ({ ok: true }) });
    const h = renderPersistence({ tabs: named('before'), saveSessionOnExit: true });
    await act(async () => {});
    h.rerender({ tabs: named('last change'), saveSessionOnExit: true });
    await act(async () => {
      expect(await flushShutdownState()).toBe(true);
    });
    const writes = calls.filter((call) => call.command === 'tabs_set');
    expect(writes).toHaveLength(1);
    expect(JSON.stringify(writes[0]?.args)).toContain('last change');
  });

  test('disabling session saving during an older write flushes clear last', async () => {
    let finish!: (_value: unknown) => void;
    const calls = installApi({
      tabs_get: () => ({}),
      tabs_set: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
      tabs_clear: () => ({ ok: true }),
    });
    const h = renderPersistence({ tabs: named('old'), saveSessionOnExit: true });
    await settle(h);
    h.rerender({ tabs: named('new'), saveSessionOnExit: false });
    let done = false;
    const closing = flushShutdownState().then((ok) => {
      done = true;
      return ok;
    });
    await act(async () => {});
    expect(done).toBe(false);
    await act(async () => {
      finish({ ok: true });
      expect(await closing).toBe(true);
    });
    expect(calls.filter((call) => call.command.startsWith('tabs_')).at(-1)?.command).toBe(
      'tabs_clear',
    );
  });

  test('returning to an earlier saved snapshot still wins over an in-flight different snapshot', async () => {
    let release: ((_value: unknown) => void) | undefined;
    const writes: string[] = [];
    installApi({
      tabs_get: () => ({}),
      tabs_set: (args) => {
        writes.push(JSON.stringify(args));
        if (writes.length === 2)
          return new Promise((resolve) => {
            release = resolve;
          });
        return { ok: true };
      },
    });
    const h = renderPersistence({ tabs: named('original'), saveSessionOnExit: true });
    await settle(h);
    await settle(h, { tabs: named('intermediate'), saveSessionOnExit: true });
    h.rerender({ tabs: named('original'), saveSessionOnExit: true });
    const closing = flushShutdownState();
    await act(async () => {
      release!({ ok: true });
      expect(await closing).toBe(true);
    });
    expect(writes).toHaveLength(3);
    expect(writes.at(-1)).toContain('original');
  });

  const settle = async (
    harness: { rerender: (_props: HarnessProps) => void },
    props?: HarnessProps,
  ) => {
    if (props) harness.rerender(props);
    // A state update React saw outside act() -- hydration finishing -- is
    // flushed when the surrounding act() exits, so the effect that schedules
    // the write only runs after this first block. Advancing the clock in the
    // same block would move it past a write that had not been scheduled yet.
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await act(async () => {});
  };

  test('a refused tab write reaches the user instead of passing for saved', async () => {
    installApi({ tabs_get: () => ({}), tabs_set: () => DISK_FULL });
    const harness = renderPersistence({ tabs: named(''), saveSessionOnExit: true });
    await settle(harness);

    expect(messages()).toEqual(['The disk is full']);
  });

  test('a rejected tab write is reported the same way as a refused one', async () => {
    installApi({
      tabs_get: () => ({}),
      tabs_set: () => {
        throw new Error('The connection to the backend is gone');
      },
    });
    const harness = renderPersistence({ tabs: named(''), saveSessionOnExit: true });
    await settle(harness);

    expect(messages()).toEqual(['The connection to the backend is gone']);
  });

  test('the same failure is shown once, and a later one is shown again', async () => {
    let answer: unknown = DISK_FULL;
    installApi({ tabs_get: () => ({}), tabs_set: () => answer });
    const harness = renderPersistence({ tabs: named(''), saveSessionOnExit: true });
    await settle(harness);
    await settle(harness, { tabs: named('one'), saveSessionOnExit: true });
    expect(messages()).toEqual(['The disk is full']);

    answer = undefined;
    await settle(harness, { tabs: named('two'), saveSessionOnExit: true });
    answer = DISK_FULL;
    await settle(harness, { tabs: named('three'), saveSessionOnExit: true });

    expect(messages()).toEqual(['The disk is full', 'The disk is full']);
  });

  test('a successful write is silent and carries the tab state', async () => {
    const calls = installApi({ tabs_get: () => ({}), tabs_set: () => undefined });
    const harness = renderPersistence({ tabs: named('one'), saveSessionOnExit: true });
    await settle(harness);

    expect(failures).toEqual([]);
    const write = calls.find(({ command }) => command === 'tabs_set');
    expect(write?.args).toMatchObject({
      state: { activeTabId: 'tab-1', tabs: [{ id: 'tab-1', name: 'one' }] },
    });
  });

  test('turning session saving off reports a clear that did not happen', async () => {
    installApi({ tabs_get: () => ({}), tabs_set: () => undefined, tabs_clear: () => DISK_FULL });
    const harness = renderPersistence({ tabs: named(''), saveSessionOnExit: true });
    await settle(harness);
    await settle(harness, { tabs: named(''), saveSessionOnExit: false });

    expect(messages()).toEqual(['The disk is full']);
  });

  test('an older snapshot never lands after a newer one', async () => {
    const pending: Array<(_value: unknown) => void> = [];
    const written: unknown[] = [];
    installApi({
      tabs_get: () => ({}),
      tabs_set: (args) => {
        written.push(args);
        return new Promise((resolve) => pending.push(resolve));
      },
    });
    const harness = renderPersistence({ tabs: named('one'), saveSessionOnExit: true });
    await settle(harness);
    expect(written).toHaveLength(1);

    // The second write waits for the first to answer: tabs_set replaces the
    // whole state, so an older snapshot landing last would restore stale tabs.
    await settle(harness, { tabs: named('two'), saveSessionOnExit: true });
    expect(written).toHaveLength(1);

    await act(async () => {
      pending.shift()?.(undefined);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(written).toHaveLength(2);
    expect(
      written.map((args) => (args as { state: { tabs: { name: string }[] } }).state.tabs[0]!.name),
    ).toEqual(['one', 'two']);
  });

  test.each([
    [true, 1],
    [false, 0],
  ])(
    'a restored bookmark tab reconnects on startup only with the setting on (%s)',
    async (autoReconnectTabs, connects) => {
      installApi({
        tabs_get: () => ({
          activeTabId: 'restored',
          tabs: [
            {
              id: 'restored',
              panes: {
                a: { kind: 'local', path: 'C:\\' },
                b: { kind: 'remote', siteId: 's1', path: '/pub' },
              },
            },
          ],
        }),
        tabs_set: () => ({ ok: true }),
      });
      window.api.sites.list = async () =>
        [
          { id: 's1', name: 'Box', protocol: 'sftp', host: 'box.test', port: 22, user: 'me' },
        ] as never;
      window.api.settings.get = async () =>
        ({ saveSessionOnExit: true, autoReconnectTabs }) as never;
      const setTabs = vi.fn();
      const connectPane = vi.fn(() => async () => undefined);
      const refreshPane = vi.fn(async () => undefined);
      const tabs = named('current');
      renderHook(() =>
        usePaneSessionPersistence({
          tabs,
          activeTabId: tabs[0]!.id,
          setTabs,
          setActiveTabId: vi.fn(),
          panes: tabs[0]!.panes,
          saveSessionOnExit: true,
          refreshPane,
          connectPane,
        }),
      );
      await act(async () => {});

      // Either way the tab comes back with its bookmark and the local pane is listed.
      expect(setTabs.mock.lastCall?.[0][0].panes.b).toMatchObject({ siteId: 's1', path: '/pub' });
      expect(refreshPane).toHaveBeenCalledWith('a', 'C:\\', expect.anything(), 'restored', {
        fallbackToHome: true,
      });
      expect(connectPane).toHaveBeenCalledTimes(connects);
      if (connects) {
        expect(connectPane).toHaveBeenCalledWith(
          'b',
          expect.objectContaining({ host: 'box.test' }),
          expect.anything(),
          'restored',
          '/pub',
        );
      }
    },
  );

  test('a folder opened while the session loads is not replaced by the start folder', async () => {
    let answer!: (_value: unknown) => void;
    installApi({ tabs_get: () => new Promise((resolve) => (answer = resolve)) });
    const refreshPane = vi.fn(async (_id: string) => undefined);
    const tab = makeTab('tab-1');
    tab.panes.b = makePane('b', 'local');
    const h = renderHook(
      ({ panes }: { panes: TabState['panes'] }) =>
        usePaneSessionPersistence({
          tabs: [tab],
          activeTabId: tab.id,
          setTabs: vi.fn(),
          setActiveTabId: vi.fn(),
          panes,
          saveSessionOnExit: true,
          refreshPane,
          connectPane: () => async () => undefined,
        }),
      { initialProps: { panes: tab.panes } },
    );
    // The user opens a folder in pane a; its listing is still on its way.
    h.rerender({ panes: { ...tab.panes, a: { ...tab.panes.a, loading: true } } });
    await act(async () => answer({}));

    expect(refreshPane.mock.calls.map((call) => call[0])).toEqual(['b']);
  });
});

test('a folder opened while a saved session loads stays open in the restored tab', async () => {
  let answer!: (_value: unknown) => void;
  installApi({ tabs_get: () => new Promise((resolve) => (answer = resolve)) });
  const refreshPane = vi.fn(async (_id: string, _path?: string) => undefined);
  const setTabs = vi.fn();
  const setActiveTabId = vi.fn();
  const tab = makeTab('start');
  const h = renderHook(
    ({ panes }: { panes: TabState['panes'] }) =>
      usePaneSessionPersistence({
        tabs: [tab],
        activeTabId: tab.id,
        setTabs,
        setActiveTabId,
        panes,
        saveSessionOnExit: true,
        refreshPane,
        connectPane: () => async () => undefined,
      }),
    { initialProps: { panes: tab.panes } },
  );
  const opened = { ...tab.panes.a, loading: true };
  h.rerender({ panes: { ...tab.panes, a: opened } });
  await act(async () =>
    answer({
      activeTabId: 'saved',
      tabs: [
        { id: 'saved', name: 'Saved', panes: { a: { kind: 'local', path: 'C:\\saved' } } },
        { id: 'other', panes: { a: { kind: 'local', path: 'C:\\other' } } },
      ],
    }),
  );

  const [restored] = setTabs.mock.lastCall as [TabState[]];
  // The listing on its way lands in the tab it was asked for, which keeps its name.
  expect(restored[0]).toMatchObject({ id: 'start', name: 'Saved' });
  expect(restored[0]!.panes.a).toBe(opened);
  expect(setActiveTabId).toHaveBeenLastCalledWith('start');
  // The other tab is listed as saved; the pane the user opened is not listed again.
  expect(refreshPane.mock.calls.map((call) => [call[0], call[1]])).toEqual([['a', 'C:\\other']]);
});
test('startup restore forwards openTerminalOnConnect for SFTP bookmarks', async () => {
  installApi({
    tabs_get: () => ({
      activeTabId: 'saved',
      tabs: [
        {
          id: 'saved',
          panes: {
            a: { kind: 'local', path: 'C:\\work' },
            b: { kind: 'remote', siteId: 'sftp-term', path: '/srv' },
          },
        },
      ],
    }),
    tabs_set: () => ({ ok: true }),
  });
  window.api.sites.list = async () =>
    [
      {
        id: 'sftp-term',
        name: 'Shell Box',
        protocol: 'sftp',
        host: 'shell.example.test',
        port: 22,
        user: 'ops',
        openTerminalOnConnect: true,
      },
    ] as never;
  window.api.settings.get = async () =>
    ({ saveSessionOnExit: true, autoReconnectTabs: true }) as never;
  const connectPane = vi.fn<Parameters<typeof usePaneSessionPersistence>[0]['connectPane']>(
    () => async () => undefined,
  );
  const tab = makeTab('start');
  renderHook(() =>
    usePaneSessionPersistence({
      tabs: [tab],
      activeTabId: tab.id,
      setTabs: vi.fn(),
      setActiveTabId: vi.fn(),
      panes: tab.panes,
      saveSessionOnExit: true,
      refreshPane: vi.fn(async () => undefined),
      connectPane,
    }),
  );

  await waitFor(() => expect(connectPane).toHaveBeenCalledOnce());
  expect(connectPane.mock.calls[0]?.[5]).toEqual({ openTerminal: true });
});

describe('pane session startup hydration optimizations', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('does not rewrite tabs.json after hydrating unchanged tabs, then saves on navigation', async () => {
    const calls = installApi({
      tabs_get: () => ({
        activeTabId: 'saved',
        tabs: [
          {
            id: 'saved',
            name: 'Work',
            syncBrowsing: false,
            panes: {
              a: { kind: 'local', path: 'C:\\work' },
              b: { kind: 'remote' },
            },
          },
        ],
      }),
      tabs_set: () => ({ ok: true }),
    });

    const { result } = renderHook(() => {
      const [tabs, setTabs] = useState<TabState[]>(() => [makeTab('initial')]);
      const [activeTabId, setActiveTabId] = useState('initial');
      const active = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0]!;
      usePaneSessionPersistence({
        tabs,
        activeTabId,
        setTabs,
        setActiveTabId,
        panes: active.panes,
        saveSessionOnExit: true,
        refreshPane: async () => undefined,
        connectPane: () => async () => undefined,
      });
      return { tabs, setTabs };
    });

    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(calls.filter((call) => call.command === 'tabs_set')).toHaveLength(0);

    // Navigating to a different folder persists the change after the debounce.
    act(() => {
      result.current.setTabs((prev) =>
        prev.map((tab) => ({
          ...tab,
          panes: {
            ...tab.panes,
            a: { ...tab.panes.a, path: 'C:\\work\\sub' },
          },
        })),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    const writes = calls.filter((call) => call.command === 'tabs_set');
    expect(writes).toHaveLength(1);
    expect(JSON.stringify(writes[0]?.args)).toContain('sub');
  });

  test('pure-local persisted tabs restore setTabs strictly before refreshPane without waiting on sites.list', async () => {
    installApi({
      tabs_get: () => ({
        activeTabId: 'local-only',
        tabs: [
          {
            id: 'local-only',
            name: 'Local',
            panes: {
              a: { kind: 'local', path: 'C:\\alpha' },
              b: { kind: 'remote' },
            },
          },
        ],
      }),
      tabs_set: () => ({ ok: true }),
    });
    const sitesList = vi.fn(() => new Promise<never>(() => {}));
    window.api.sites.list = sitesList;

    const order: string[] = [];
    const setTabs = vi.fn(() => {
      order.push('setTabs');
    });
    const setActiveTabId = vi.fn(() => {
      order.push('setActiveTabId');
    });
    const refreshPane = vi.fn(async () => {
      order.push('refreshPane');
    });
    const tab = makeTab('start');

    renderHook(() =>
      usePaneSessionPersistence({
        tabs: [tab],
        activeTabId: tab.id,
        setTabs,
        setActiveTabId,
        panes: tab.panes,
        saveSessionOnExit: true,
        refreshPane,
        connectPane: () => async () => undefined,
      }),
    );

    await act(async () => {});

    expect(sitesList).not.toHaveBeenCalled();
    expect(order).toEqual(['setTabs', 'setActiveTabId', 'refreshPane']);
    expect(refreshPane).toHaveBeenCalledWith('a', 'C:\\alpha', expect.anything(), 'local-only', {
      fallbackToHome: true,
    });
  });

  test('respects saveSessionOnExit false from disk even when initial prop starts stale true', async () => {
    const calls = installApi({
      tabs_get: () => ({
        activeTabId: 'saved',
        tabs: [
          {
            id: 'saved',
            name: 'Saved',
            panes: { a: { kind: 'local', path: 'C:\\work' }, b: { kind: 'remote' } },
          },
        ],
      }),
      tabs_set: () => ({ ok: true }),
      tabs_clear: () => ({ ok: true }),
    });
    window.api.settings.get = async () => ({ saveSessionOnExit: false }) as never;

    const h = renderPersistence({ tabs: named('stale'), saveSessionOnExit: true });
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(calls.filter((call) => call.command === 'tabs_set')).toHaveLength(0);
    expect(calls.filter((call) => call.command === 'tabs_clear')).toHaveLength(1);

    // Bootstrap later settles the prop to false without triggering a duplicate clear.
    h.rerender({ tabs: named('stale'), saveSessionOnExit: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(calls.filter((call) => call.command === 'tabs_set')).toHaveLength(0);
    expect(calls.filter((call) => call.command === 'tabs_clear')).toHaveLength(1);

    await act(async () => {
      expect(await flushShutdownState()).toBe(true);
    });
    expect(calls.filter((call) => call.command === 'tabs_set')).toHaveLength(0);
  });

  test('skips tabs_clear on startup when saveSessionOnExit is false and tabs.json is already empty', async () => {
    const calls = installApi({
      tabs_get: () => ({}),
      tabs_clear: () => ({ ok: true }),
    });
    window.api.settings.get = async () => ({ saveSessionOnExit: false }) as never;
    const refreshPane = vi.fn(async () => undefined);
    const tab = makeTab('start');

    const { result } = renderHook(() =>
      usePaneSessionPersistence({
        tabs: [tab],
        activeTabId: tab.id,
        setTabs: vi.fn(),
        setActiveTabId: vi.fn(),
        panes: tab.panes,
        saveSessionOnExit: false,
        refreshPane,
        connectPane: () => async () => undefined,
      }),
    );

    await act(async () => {});
    expect(result.current).toBe(true);
    expect(calls.filter((call) => call.command === 'tabs_clear')).toHaveLength(0);
    expect(refreshPane).toHaveBeenCalledTimes(1);
  });

  test('starts local pane refresh without awaiting a pending tabs_clear when saveSessionOnExit is false', async () => {
    let finishClear!: (_value: unknown) => void;
    const calls = installApi({
      tabs_get: () => ({
        activeTabId: 'stale',
        tabs: [
          {
            id: 'stale',
            panes: { a: { kind: 'local', path: 'C:\\stale' }, b: { kind: 'remote' } },
          },
        ],
      }),
      tabs_clear: () =>
        new Promise((resolve) => {
          finishClear = resolve;
        }),
    });
    window.api.settings.get = async () => ({ saveSessionOnExit: false }) as never;
    const refreshPane = vi.fn(async () => undefined);
    const tab = makeTab('start');

    const { result } = renderHook(() =>
      usePaneSessionPersistence({
        tabs: [tab],
        activeTabId: tab.id,
        setTabs: vi.fn(),
        setActiveTabId: vi.fn(),
        panes: tab.panes,
        saveSessionOnExit: false,
        refreshPane,
        connectPane: () => async () => undefined,
      }),
    );

    await act(async () => {});
    expect(result.current).toBe(true);
    expect(refreshPane).toHaveBeenCalledTimes(1);
    expect(calls.filter((call) => call.command === 'tabs_clear')).toHaveLength(1);

    await act(async () => {
      finishClear({ ok: true });
    });
  });

  test('reverting to the last saved snapshot after a failed write withdraws the failure and allows shutdown', async () => {
    let answer: unknown = { ok: true };
    const calls = installApi({
      tabs_get: () => ({}),
      tabs_set: () => answer,
    });
    const reported: unknown[] = [];
    const withdrawn: unknown[] = [];
    const release = setAsyncFailureSink(
      (error) => reported.push(error),
      (error) => withdrawn.push(error),
    );
    try {
      const h = renderPersistence({ tabs: named('saved'), saveSessionOnExit: true });
      await act(async () => {});
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(calls.filter((call) => call.command === 'tabs_set')).toHaveLength(1);

      // Next change fails to write and reports a banner error.
      answer = DISK_FULL;
      h.rerender({ tabs: named('unsaved'), saveSessionOnExit: true });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(reported).toHaveLength(1);
      expect(withdrawn).toHaveLength(0);

      // Returning to the already-saved snapshot clears the failure without another disk write.
      h.rerender({ tabs: named('saved'), saveSessionOnExit: true });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(withdrawn).toHaveLength(1);
      expect(calls.filter((call) => call.command === 'tabs_set')).toHaveLength(2);

      await act(async () => {
        expect(await flushShutdownState()).toBe(true);
      });
      expect(calls.filter((call) => call.command === 'tabs_set')).toHaveLength(2);
    } finally {
      release();
    }
  });

  test('persists once when hydration repairs persisted tabs (e.g. deleted siteId)', async () => {
    const calls = installApi({
      tabs_get: () => ({
        activeTabId: 'saved',
        tabs: [
          {
            id: 'saved',
            name: 'Repaired',
            syncBrowsing: false,
            panes: {
              a: { kind: 'local', path: 'C:\\work' },
              b: { kind: 'remote', siteId: 'deleted-site', path: '/srv' },
            },
          },
        ],
      }),
      tabs_set: () => ({ ok: true }),
    });
    window.api.sites.list = async () => [];

    renderHook(() => {
      const [tabs, setTabs] = useState<TabState[]>(() => [makeTab('initial')]);
      const [activeTabId, setActiveTabId] = useState('initial');
      const active = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0]!;
      usePaneSessionPersistence({
        tabs,
        activeTabId,
        setTabs,
        setActiveTabId,
        panes: active.panes,
        saveSessionOnExit: true,
        refreshPane: async () => undefined,
        connectPane: () => async () => undefined,
      });
    });

    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    const writes = calls.filter((call) => call.command === 'tabs_set');
    expect(writes).toHaveLength(1);
    expect(JSON.stringify(writes[0]?.args)).not.toContain('deleted-site');
  });

  test('startup hydration applies stored defaultLocalPath, ftpActiveMode, connectTimeout and reuses bootstrap sites', async () => {
    const sitesListCalls: number[] = [];
    const connectCalls: Array<{
      id: string;
      options: { openTerminal?: boolean; timeoutMs?: number; activeMode?: boolean } | undefined;
    }> = [];
    const refreshCalls: Array<{ id: string; targetPath: string | undefined }> = [];

    installApi({
      tabs_get: () => ({
        activeTabId: 'saved',
        tabs: [
          {
            id: 'saved',
            name: 'Saved',
            panes: {
              a: { kind: 'local', path: '' },
              b: { kind: 'remote', siteId: 'site-1', path: '/pub' },
            },
          },
        ],
      }),
      tabs_set: () => ({ ok: true }),
    });
    window.api.sites.list = async () => {
      sitesListCalls.push(1);
      return [
        {
          id: 'site-1',
          name: 'FTP Box',
          protocol: 'ftp',
          host: 'ftp.example.com',
          port: 21,
          user: 'demo',
          remotePath: '/pub',
        },
      ];
    };
    window.api.settings.get = async () =>
      ({
        saveSessionOnExit: true,
        autoReconnectTabs: true,
        defaultLocalPath: 'D:\\Projects',
        ftpActiveMode: true,
        connectTimeout: 45000,
      }) as never;

    const refreshPane = vi.fn(async (id: 'a' | 'b', targetPath?: string) => {
      refreshCalls.push({ id, targetPath });
    });
    const connectPane = vi.fn(
      (
        id: 'a' | 'b',
        _overrideForm?: unknown,
        _paneOverride?: unknown,
        _tabId?: string,
        _startPath?: string,
        options?: { openTerminal?: boolean; timeoutMs?: number; activeMode?: boolean },
      ) =>
        async () => {
          connectCalls.push({ id, options });
        },
    );

    const bootstrapSites = window.api.sites.list();
    const tab = makeTab('initial');
    renderHook(() =>
      usePaneSessionPersistence({
        tabs: [tab],
        activeTabId: tab.id,
        setTabs: vi.fn(),
        setActiveTabId: vi.fn(),
        panes: tab.panes,
        saveSessionOnExit: true,
        refreshPane,
        connectPane,
        getInitialSites: () => bootstrapSites,
      } as Parameters<typeof usePaneSessionPersistence>[0]),
    );

    await act(async () => {});

    expect(refreshCalls).toEqual([{ id: 'a', targetPath: 'D:\\Projects' }]);
    expect(connectCalls).toEqual([{ id: 'b', options: { timeoutMs: 45000, activeMode: true } }]);
    expect(sitesListCalls).toHaveLength(1);
  });
});
