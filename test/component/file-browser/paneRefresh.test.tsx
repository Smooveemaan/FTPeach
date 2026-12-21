import { act, renderHook } from '@testing-library/react';
import { expect, test, vi, type Mock } from 'vitest';
import { usePaneRefresh } from '../../../src/features/file-browser/panes/usePaneRefresh.ts';
import { makeTab } from '../../../src/features/file-browser/panes/paneModel.ts';
import type { PaneState } from '../../../src/features/file-browser/panes/paneModel.ts';
import { friendlyError } from '../../../src/shared/errorMessages.ts';
import { useApplicationError } from '../../../src/app/useApplicationError.ts';
import {
  markConnectionDead,
  resetTransfersStoreForTests,
} from '../../../src/features/transfers/transferStore.ts';

/** What each call made of the pane given: a patch that is a function is worked out on it. */
const patches = (updatePane: Mock, pane: PaneState): Partial<PaneState>[] =>
  updatePane.mock.calls.map(([, patch]) => (typeof patch === 'function' ? patch(pane) : patch));

test.each(['connecting', 'connected'] as const)(
  'reports listing failure globally only outside connection setup (%s)',
  async (status) => {
    const tab = makeTab('tab');
    tab.panes.b.kind = 'remote';
    tab.panes.b.connectionId = 'session';
    tab.panes.b.status = status;
    const failure = { ok: false, errorCode: 'invalidInput', error: 'Invalid URL', entries: [] };
    window.api = {
      session: { list: vi.fn().mockResolvedValue(failure) },
    } as unknown as Window['api'];
    const reportError = vi.fn();
    const { result } = renderHook(() =>
      usePaneRefresh({
        panes: tab.panes,
        activeTabId: tab.id,
        updatePane: vi.fn(),
        reportError,
        defaultLocalPath: '',
      }),
    );
    await act(async () => {
      expect(await result.current.refreshPane('b', '/')).toEqual(failure);
    });
    expect(reportError).toHaveBeenCalledTimes(status === 'connecting' ? 0 : 1);
  },
);

test('a lost connection puts the pane in error, unless the user closed it', async () => {
  resetTransfersStoreForTests();
  const tab = makeTab('tab');
  tab.panes.b.kind = 'remote';
  tab.panes.b.connectionId = 'session';
  tab.panes.b.status = 'connected';
  // What WebDAV answers once its server is gone: a new connection is refused,
  // which the pane tells as the lost connection it is.
  const failure = {
    ok: false,
    errorCode: 'connectionRefused',
    error: 'The server refused the connection',
    entries: [],
  };
  window.api = {
    session: { list: vi.fn().mockResolvedValue(failure) },
  } as unknown as Window['api'];
  const reportError = vi.fn();
  const updatePane = vi.fn();
  const { result } = renderHook(() =>
    usePaneRefresh({
      panes: tab.panes,
      activeTabId: tab.id,
      updatePane,
      reportError,
      defaultLocalPath: '',
    }),
  );

  await act(async () => {
    await result.current.refreshPane('b', '/');
  });
  // The pane offers to connect again instead of staying green, and no longer
  // shows the files of a server it cannot reach.
  expect(updatePane).toHaveBeenLastCalledWith(
    'b',
    expect.objectContaining({
      status: 'error',
      errorMessage: friendlyError({ code: 'connectionLost' }),
      entries: [],
    }),
    tab.id,
  );

  updatePane.mockClear();
  markConnectionDead('session');
  await act(async () => {
    await result.current.refreshPane('b', '/sub');
  });
  expect(updatePane, 'the user hung up; the server did not').not.toHaveBeenCalledWith(
    'b',
    expect.objectContaining({ status: 'error' }),
    tab.id,
  );
  expect(reportError).not.toHaveBeenCalled();
  resetTransfersStoreForTests();
});

test('a successful late reply cannot repopulate a closed remote pane', async () => {
  resetTransfersStoreForTests();
  const tab = makeTab('late');
  tab.panes.b.kind = 'remote';
  tab.panes.b.connectionId = 'late-session';
  tab.panes.b.status = 'connected';
  let resolve!: (_value: unknown) => void;
  window.api = {
    session: {
      list: () =>
        new Promise((done) => {
          resolve = done;
        }),
    },
  } as unknown as Window['api'];
  const updatePane = vi.fn();
  const { result, unmount } = renderHook(() =>
    usePaneRefresh({
      panes: tab.panes,
      activeTabId: tab.id,
      updatePane,
      reportError: vi.fn(),
      defaultLocalPath: '',
    }),
  );
  let pending!: ReturnType<typeof result.current.refreshPane>;
  await act(async () => {
    pending = result.current.refreshPane('b', '/');
  });
  markConnectionDead('late-session');
  await act(async () => {
    resolve({ ok: true, entries: [{ name: 'stale' }] });
    await pending;
  });
  expect(patches(updatePane, tab.panes.a).some((patch) => 'entries' in patch)).toBe(false);
  unmount();
  resetTransfersStoreForTests();
});

test('local navigation and unmount abort obsolete listings without publishing their data', async () => {
  const tab = makeTab('local');
  const requests: Array<{ signal: AbortSignal; resolve: (_value: unknown) => void }> = [];
  window.api = {
    fsLocal: {
      list: (_path: string, _key: string, signal: AbortSignal) =>
        new Promise((resolve) => {
          requests.push({ signal, resolve });
        }),
    },
  } as unknown as Window['api'];
  const updatePane = vi.fn();
  const { result, unmount } = renderHook(() =>
    usePaneRefresh({
      panes: tab.panes,
      activeTabId: tab.id,
      updatePane,
      reportError: vi.fn(),
      defaultLocalPath: '',
    }),
  );
  let first!: ReturnType<typeof result.current.refreshPane>;
  let second!: ReturnType<typeof result.current.refreshPane>;
  await act(async () => {
    first = result.current.refreshPane('a', 'C:\\first');
  });
  await act(async () => {
    second = result.current.refreshPane('a', 'C:\\second');
  });
  expect(requests[0]!.signal.aborted).toBe(true);
  await act(async () => {
    requests[1]!.resolve({ ok: true, path: 'C:\\second', entries: [] });
    await second;
    requests[0]!.resolve({ ok: true, path: 'C:\\first', entries: [{ name: 'stale' }] });
    await first;
  });
  expect(
    patches(updatePane, tab.panes.a)
      .filter((patch) => 'entries' in patch)
      .map((patch) => patch.path),
  ).toEqual(['C:\\second']);
  let last!: ReturnType<typeof result.current.refreshPane>;
  await act(async () => {
    last = result.current.refreshPane('a', 'C:\\last');
  });
  unmount();
  expect(requests[2]!.signal.aborted).toBe(true);
  requests[2]!.resolve({ ok: true, entries: [] });
  await last;
});

test('switching a pane back to local keeps the listing it just started', async () => {
  const remoteTab = makeTab('switch');
  remoteTab.panes.a.kind = 'remote';
  remoteTab.panes.a.status = 'idle';
  const requests: Array<{ signal: AbortSignal; resolve: (_value: unknown) => void }> = [];
  window.api = {
    fsLocal: {
      list: (_path: string, _key: string, signal: AbortSignal) =>
        new Promise((resolve) => {
          requests.push({ signal, resolve });
        }),
    },
  } as unknown as Window['api'];
  const updatePane = vi.fn();
  const { result, rerender, unmount } = renderHook(
    ({ panes }) =>
      usePaneRefresh({
        panes,
        activeTabId: remoteTab.id,
        updatePane,
        reportError: vi.fn(),
        defaultLocalPath: '',
      }),
    { initialProps: { panes: remoteTab.panes } },
  );
  const localPanes = { ...remoteTab.panes, a: { ...remoteTab.panes.a, kind: 'local' as const } };
  let pending!: ReturnType<typeof result.current.refreshPane>;
  // Like switchPaneToLocal: the listing starts before the new kind is rendered.
  await act(async () => {
    pending = result.current.refreshPane('a', '', localPanes.a);
  });
  rerender({ panes: localPanes });
  expect(requests[0]!.signal.aborted).toBe(false);
  await act(async () => {
    requests[0]!.resolve({ ok: true, path: 'C:/root', entries: [] });
    await pending;
  });
  expect(updatePane.mock.lastCall?.slice(0, 1)).toEqual(['a']);
  expect(updatePane.mock.lastCall?.[2]).toBe(remoteTab.id);
  expect(patches(updatePane, localPanes.a).at(-1)).toEqual(
    expect.objectContaining({ loading: false, path: 'C:/root' }),
  );
  unmount();
});

test('switching a pane away from local aborts its listing and clears the spinner', async () => {
  const tab = makeTab('away');
  const requests: Array<{ signal: AbortSignal; resolve: (_value: unknown) => void }> = [];
  window.api = {
    fsLocal: {
      list: (_path: string, _key: string, signal: AbortSignal) =>
        new Promise((resolve) => {
          requests.push({ signal, resolve });
        }),
    },
  } as unknown as Window['api'];
  const updatePane = vi.fn();
  const { result, rerender, unmount } = renderHook(
    ({ panes }) =>
      usePaneRefresh({
        panes,
        activeTabId: tab.id,
        updatePane,
        reportError: vi.fn(),
        defaultLocalPath: '',
      }),
    { initialProps: { panes: tab.panes } },
  );
  let pending!: ReturnType<typeof result.current.refreshPane>;
  await act(async () => {
    pending = result.current.refreshPane('a', 'C:/root');
  });
  rerender({ panes: { ...tab.panes, a: { ...tab.panes.a, kind: 'remote' as const } } });
  expect(requests[0]!.signal.aborted).toBe(true);
  await act(async () => {
    requests[0]!.resolve({ ok: true, path: 'C:/root', entries: [{ name: 'stale' }] });
    await pending;
  });
  expect(patches(updatePane, tab.panes.a).some((patch) => 'entries' in patch)).toBe(false);
  expect(updatePane).toHaveBeenLastCalledWith('a', { loading: false }, tab.id);
  unmount();
});

test('a transfer refresh leaves a pane the user browsed away from, and keeps the selection', async () => {
  const tab = makeTab('follow');
  tab.panes.b.kind = 'remote';
  tab.panes.b.connectionId = 'session';
  tab.panes.b.status = 'connected';
  tab.panes.b.path = '/upload';
  tab.panes.b.selected = new Set(['kept', 'gone']);
  const list = vi
    .fn()
    .mockResolvedValue({ ok: true, entries: [{ name: 'kept' }, { name: 'new' }] });
  window.api = { session: { list } } as unknown as Window['api'];
  const updatePane = vi.fn();
  const { result, rerender } = renderHook(
    ({ panes }) =>
      usePaneRefresh({
        panes,
        activeTabId: tab.id,
        updatePane,
        reportError: vi.fn(),
        defaultLocalPath: '',
      }),
    { initialProps: { panes: tab.panes } },
  );
  const refresh = result.current.refreshPaneIfAt;
  await act(async () => {
    await refresh('b', '/upload');
  });
  expect(updatePane.mock.lastCall?.[2]).toBe(tab.id);
  expect(patches(updatePane, tab.panes.b).at(-1)).toEqual(
    expect.objectContaining({ path: '/upload', selected: new Set(['kept']) }),
  );
  // The user went into another folder while the transfer kept reporting.
  rerender({ panes: { ...tab.panes, b: { ...tab.panes.b, path: '/upload/many' } } });
  list.mockClear();
  await act(async () => {
    await refresh('b', '/upload');
  });
  expect(list).not.toHaveBeenCalled();
});

test('a listing that works clears only the error a failed listing put up', async () => {
  const tab = makeTab('tab');
  tab.panes.b.kind = 'remote';
  tab.panes.b.connectionId = 'session';
  tab.panes.b.status = 'connected';
  const failure = { ok: false, errorCode: 'invalidInput', error: 'Invalid URL', entries: [] };
  const list = vi.fn().mockResolvedValue({ ok: true, entries: [] });
  window.api = { session: { list } } as unknown as Window['api'];
  const { result } = renderHook(() => {
    const errors = useApplicationError();
    const refresh = usePaneRefresh({
      panes: tab.panes,
      activeTabId: tab.id,
      updatePane: vi.fn(),
      reportError: errors.reportError,
      withdrawError: errors.withdrawError,
      defaultLocalPath: '',
    });
    return { errors, refresh };
  });
  act(() => result.current.errors.setErrorMessage('Could not delete folder'));
  await act(async () => {
    await result.current.refresh.refreshPane('b', '/');
  });
  expect(result.current.errors.errorMessage).toBe('Could not delete folder');

  list.mockResolvedValueOnce(failure);
  await act(async () => {
    await result.current.refresh.refreshPane('b', '/');
  });
  expect(result.current.errors.errorMessage).toBe('An unexpected error occurred.');
  await act(async () => {
    await result.current.refresh.refreshPane('b', '/');
  });
  expect(result.current.errors.errorMessage).toBe('Could not delete folder');
});

test('a selection made while the folder is listed again is the one kept', async () => {
  const tab = makeTab('reselect');
  tab.panes.a.path = 'C:/root';
  tab.panes.a.selected = new Set(['first.txt']);
  let answer!: (_value: unknown) => void;
  window.api = {
    fsLocal: { list: () => new Promise((resolve) => (answer = resolve)) },
  } as unknown as Window['api'];
  const updatePane = vi.fn();
  const { result } = renderHook(() =>
    usePaneRefresh({
      panes: tab.panes,
      activeTabId: tab.id,
      updatePane,
      reportError: vi.fn(),
      defaultLocalPath: '',
    }),
  );
  let pending!: ReturnType<typeof result.current.refreshPane>;
  await act(async () => {
    pending = result.current.refreshPane('a', 'C:/root');
  });
  // While the list loads the user picks two other files, one of them since deleted.
  const now = { ...tab.panes.a, selected: new Set(['second.txt', 'gone.txt']) };
  await act(async () => {
    answer({
      ok: true,
      path: 'C:/root',
      entries: [{ name: 'first.txt' }, { name: 'second.txt' }],
    });
    await pending;
  });
  expect(patches(updatePane, now).at(-1)?.selected).toEqual(new Set(['second.txt']));
});

test('a refresh asked while the folder is being listed lists it again afterwards', async () => {
  const tab = makeTab('again');
  tab.panes.a.path = 'C:/root';
  const answers: Array<(_value: unknown) => void> = [];
  window.api = {
    fsLocal: { list: () => new Promise((resolve) => answers.push(resolve)) },
  } as unknown as Window['api'];
  const updatePane = vi.fn();
  const { result } = renderHook(() =>
    usePaneRefresh({
      panes: tab.panes,
      activeTabId: tab.id,
      updatePane,
      reportError: vi.fn(),
      defaultLocalPath: '',
    }),
  );
  let first!: ReturnType<typeof result.current.refreshPane>;
  let second!: ReturnType<typeof result.current.refreshPane>;
  let third!: ReturnType<typeof result.current.refreshPane>;
  await act(async () => {
    first = result.current.refreshPane('a', 'C:/root');
    // Something is added; Refresh is pressed twice while the old listing runs.
    second = result.current.refreshPane('a', 'C:/root');
    third = result.current.refreshPane('a', 'C:/root');
  });
  expect(answers).toHaveLength(1);
  await act(async () => {
    answers[0]!({ ok: true, path: 'C:/root', entries: [] });
    await first;
  });
  // One more listing, for both refreshes, and it shows the new file.
  expect(answers).toHaveLength(2);
  await act(async () => {
    answers[1]!({ ok: true, path: 'C:/root', entries: [{ name: 'new.txt' }] });
    await Promise.all([second, third]);
  });
  expect(answers).toHaveLength(2);
  expect(patches(updatePane, tab.panes.a).at(-1)?.entries).toEqual([{ name: 'new.txt' }]);
});

test.each(['permissionDenied', 'notFound'] as const)(
  'startup local restore falls back to home folder on %s and names the unavailable path',
  async (errorCode) => {
    const tab = makeTab('restore');
    tab.panes.a.path = 'C:\\Users\\OtherUser\\Documents';
    const list = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, errorCode, error: 'Failed', entries: [] })
      .mockResolvedValueOnce({
        ok: true,
        path: 'C:\\Users\\CurrentUser',
        entries: [{ name: 'Desktop', isDirectory: true }],
      });
    window.api = { fsLocal: { list } } as unknown as Window['api'];
    const updatePane = vi.fn();
    const { result } = renderHook(() => {
      const errors = useApplicationError();
      const refresh = usePaneRefresh({
        panes: tab.panes,
        activeTabId: tab.id,
        updatePane,
        reportError: errors.reportError,
        withdrawError: errors.withdrawError,
        defaultLocalPath: 'C:\\Users\\OtherUser\\Default',
      });
      return { errors, refresh };
    });

    await act(async () => {
      await result.current.refresh.refreshPane(
        'a',
        'C:\\Users\\OtherUser\\Documents',
        tab.panes.a,
        tab.id,
        { fallbackToHome: true },
      );
    });

    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[0]?.[0]).toBe('C:\\Users\\OtherUser\\Documents');
    expect(list.mock.calls[1]?.[0]).toBeUndefined();
    const finalPatch = patches(updatePane, tab.panes.a).at(-1);
    expect(finalPatch).toMatchObject({
      loading: false,
      path: 'C:\\Users\\CurrentUser',
      entries: [{ name: 'Desktop', isDirectory: true }],
    });
    expect(result.current.errors.errorMessage).toContain('C:\\Users\\OtherUser\\Documents');
    expect(result.current.errors.errorMessage).toContain('home folder');
  },
);

test('manual local listing does not fall back to home on permissionDenied', async () => {
  const tab = makeTab('manual');
  tab.panes.a.path = 'C:\\Users\\CurrentUser';
  const list = vi
    .fn()
    .mockResolvedValue({ ok: false, errorCode: 'permissionDenied', error: 'Denied', entries: [] });
  window.api = { fsLocal: { list } } as unknown as Window['api'];
  const reportError = vi.fn();
  const { result } = renderHook(() =>
    usePaneRefresh({
      panes: tab.panes,
      activeTabId: tab.id,
      updatePane: vi.fn(),
      reportError,
      defaultLocalPath: '',
    }),
  );

  await act(async () => {
    await result.current.refreshPane('a', 'C:\\Protected');
  });

  expect(list).toHaveBeenCalledTimes(1);
  expect(reportError).toHaveBeenCalledWith(
    { code: 'permissionDenied', message: 'Denied' },
    'listing:manual:a',
  );
});

test('startup local fallback stops cleanly when listing home also fails', async () => {
  const tab = makeTab('double-fail');
  const list = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, errorCode: 'notFound', error: 'Gone', entries: [] })
    .mockResolvedValueOnce({
      ok: false,
      errorCode: 'permissionDenied',
      error: 'No home',
      entries: [],
    });
  window.api = { fsLocal: { list } } as unknown as Window['api'];
  const updatePane = vi.fn();
  const reportError = vi.fn();
  const { result } = renderHook(() =>
    usePaneRefresh({
      panes: tab.panes,
      activeTabId: tab.id,
      updatePane,
      reportError,
      defaultLocalPath: '',
    }),
  );

  await act(async () => {
    await result.current.refreshPane('a', 'Z:\\OfflineDrive', tab.panes.a, tab.id, {
      fallbackToHome: true,
    });
  });

  expect(list).toHaveBeenCalledTimes(2);
  expect(patches(updatePane, tab.panes.a).at(-1)).toMatchObject({ loading: false });
  expect(reportError).toHaveBeenCalledWith(
    { code: 'notFound', message: 'Gone' },
    'listing:double-fail:a',
  );
});

test('startup local fallback does not overwrite a folder opened by the user meanwhile', async () => {
  const tab = makeTab('race');
  const answers: Array<(_value: unknown) => void> = [];
  window.api = {
    fsLocal: { list: () => new Promise((resolve) => answers.push(resolve)) },
  } as unknown as Window['api'];
  const updatePane = vi.fn();
  const reportError = vi.fn();
  const { result } = renderHook(() =>
    usePaneRefresh({
      panes: tab.panes,
      activeTabId: tab.id,
      updatePane,
      reportError,
      defaultLocalPath: '',
    }),
  );

  let restored!: ReturnType<typeof result.current.refreshPane>;
  await act(async () => {
    restored = result.current.refreshPane('a', 'C:\\Missing', tab.panes.a, tab.id, {
      fallbackToHome: true,
    });
  });
  // Startup listing fails and starts listing home.
  await act(async () => {
    answers[0]!({ ok: false, errorCode: 'notFound', error: 'Gone', entries: [] });
  });
  expect(answers).toHaveLength(2);

  // User navigates to D:\Work while the home fallback is still in flight.
  let userNav!: ReturnType<typeof result.current.refreshPane>;
  await act(async () => {
    userNav = result.current.refreshPane('a', 'D:\\Work');
  });
  await act(async () => {
    answers[2]!({ ok: true, path: 'D:\\Work', entries: [{ name: 'plan.md' }] });
    await userNav;
    answers[1]!({ ok: true, path: 'C:\\Users\\CurrentUser', entries: [{ name: 'Home' }] });
    await restored;
  });

  expect(patches(updatePane, tab.panes.a).at(-1)).toMatchObject({
    loading: false,
    path: 'D:\\Work',
    entries: [{ name: 'plan.md' }],
  });
  expect(reportError).not.toHaveBeenCalled();
});

test('pressing refresh on the dead path during startup fallback does not re-list the dead path', async () => {
  const tab = makeTab('again-fallback');
  tab.panes.a.path = 'Z:\\Offline';
  const answers: Array<(_value: unknown) => void> = [];
  window.api = {
    fsLocal: { list: () => new Promise((resolve) => answers.push(resolve)) },
  } as unknown as Window['api'];
  const updatePane = vi.fn();
  const { result } = renderHook(() => {
    const errors = useApplicationError();
    const refresh = usePaneRefresh({
      panes: tab.panes,
      activeTabId: tab.id,
      updatePane,
      reportError: errors.reportError,
      withdrawError: errors.withdrawError,
      defaultLocalPath: '',
    });
    return { errors, refresh };
  });

  let startup!: ReturnType<typeof result.current.refresh.refreshPane>;
  let duplicate!: ReturnType<typeof result.current.refresh.refreshPane>;
  await act(async () => {
    startup = result.current.refresh.refreshPane('a', 'Z:\\Offline', tab.panes.a, tab.id, {
      fallbackToHome: true,
    });
    duplicate = result.current.refresh.refreshPane('a', 'Z:\\Offline');
  });
  expect(answers).toHaveLength(1);

  await act(async () => {
    answers[0]!({ ok: false, errorCode: 'notFound', error: 'Gone', entries: [] });
  });
  expect(answers).toHaveLength(2);

  await act(async () => {
    answers[1]!({ ok: true, path: 'C:\\Users\\CurrentUser', entries: [{ name: 'Home' }] });
    await Promise.all([startup, duplicate]);
  });

  expect(answers).toHaveLength(2);
  expect(patches(updatePane, tab.panes.a).at(-1)).toMatchObject({
    loading: false,
    path: 'C:\\Users\\CurrentUser',
  });
  expect(result.current.errors.errorMessage).toContain('Z:\\Offline');
});

test('browse connection loss while transfers are active keeps the pane connected with a clear message', async () => {
  const { setTransfersStore } = await import('../../../src/features/transfers/transferStore.ts');
  setTransfersStore({
    active1: {
      id: 'active1',
      name: 'big.bin',
      status: 'progress',
      bytes: 100,
      startedAt: 0,
      direction: 'up',
      protocol: 'ftp',
      connectionId: 'busy-session',
      localFile: 'C:\\big.bin',
      remoteTarget: '/IN/big.bin',
    },
  });
  const tab = makeTab('busy-browse');
  tab.panes.b.kind = 'remote';
  tab.panes.b.connectionId = 'busy-session';
  tab.panes.b.status = 'connected';
  tab.panes.b.entries = [{ name: 'existing.txt', isDirectory: false, size: 12 }];

  let listOk = false;
  window.api = {
    session: {
      list: vi.fn(async () =>
        listOk
          ? { ok: true, entries: [{ name: 'existing.txt', isDirectory: false, size: 12 }] }
          : { ok: false, errorCode: 'connectionLost', error: 'Connection closed', entries: [] },
      ),
    },
  } as unknown as Window['api'];

  const updatePane = vi.fn((_id, patch) => {
    tab.panes.b = {
      ...tab.panes.b,
      ...(typeof patch === 'function' ? patch(tab.panes.b) : patch),
    };
  });
  const { result } = renderHook(() =>
    usePaneRefresh({
      panes: tab.panes,
      activeTabId: tab.id,
      updatePane,
      reportError: vi.fn(),
      defaultLocalPath: '',
    }),
  );

  await act(async () => {
    await result.current.refreshPane('b', '/IN', tab.panes.b, tab.id);
  });

  // Pane stays connected (no Connect screen, no failed status bar) and shows the browse-unavailable message.
  expect(tab.panes.b.status).toBe('connected');
  expect(tab.panes.b.browseUnavailable).toBe(true);
  expect(tab.panes.b.entries).toHaveLength(1);
  expect(tab.panes.b.errorMessage).toMatch(/browsing is unavailable|Просмотр папок недоступен/i);

  // When browsing recovers, the banner clears.
  listOk = true;
  await act(async () => {
    await result.current.refreshPane('b', '/IN', tab.panes.b, tab.id);
  });
  expect(tab.panes.b.browseUnavailable).toBe(false);
  expect(tab.panes.b.errorMessage).toBe('');
});
