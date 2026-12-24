import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import {
  enqueueChange,
  type OpenWithLifecycleOptions,
  useOpenWithLifecycle,
} from '../../../src/features/open-with/useOpenWithLifecycle.ts';
import { OpenWithChangedPrompt } from '../../../src/app/AppDialogs.tsx';
import { useRecoveredEdits } from '../../../src/features/open-with/useRecoveredEdits.ts';
import RecoveredEditsDialog from '../../../src/features/open-with/RecoveredEditsDialog.tsx';
import type { OpenWithChange, RecoveredEdit } from '../../../src/platform/ipcContracts.ts';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const connectedTab = {
  panes: {
    a: { kind: 'remote', status: 'connected', connectionId: 'session' },
    b: { kind: 'local', status: 'connected', connectionId: null },
  },
};

function openWithHarness(initialOptions?: OpenWithLifecycleOptions) {
  let emit: (_change: OpenWithChange) => void = () => {};
  const openWithApi = {
    stop: vi.fn().mockResolvedValue({ ok: true }),
    markSynced: vi.fn().mockResolvedValue({ ok: true }),
    onChanged: (callback: (_change: OpenWithChange) => void) => {
      emit = callback;
      return () => {};
    },
    onProgress: () => () => {},
    start: vi.fn(),
  };
  const hook = renderHook(
    ({ tabs, options }: { tabs: never[]; options?: OpenWithLifecycleOptions | undefined }) =>
      useOpenWithLifecycle(tabs, openWithApi, options),
    {
      initialProps: (initialOptions
        ? { tabs: [connectedTab] as never[], options: initialOptions }
        : { tabs: [connectedTab] as never[] }) as {
        tabs: never[];
        options?: OpenWithLifecycleOptions | undefined;
      },
    },
  );
  const open = (id: string) => {
    act(() =>
      hook.result.current.setTarget({
        path: `/${id}.txt`,
        connectionId: 'session',
        paneId: 'a',
        tabId: 'tab',
      }),
    );
    act(() =>
      hook.result.current.registerOpened({
        id,
        localPath: `C:\\tmp\\${id}.txt`,
        remotePath: `/${id}.txt`,
      }),
    );
  };
  return { hook, openWithApi, open, emit: (change: OpenWithChange) => act(() => emit(change)) };
}

test('a newer revision replaces the queued one in place', () => {
  const queue = enqueueChange(enqueueChange([], { id: 'a', revision: '1' }), {
    id: 'b',
    revision: '1',
  });
  expect(enqueueChange(queue, { id: 'a', revision: '2' })).toEqual([
    { id: 'a', revision: '2' },
    { id: 'b', revision: '1' },
  ]);
});

test('Later dismisses this revision and the next changed save asks again', () => {
  const h = openWithHarness();
  h.open('a');
  h.emit({ id: 'a', revision: '1' });
  act(() => h.hook.result.current.dismissChanged(h.hook.result.current.changed!));
  expect(h.hook.result.current.changed).toBeNull();
  h.emit({ id: 'a', revision: '2' });
  expect(h.hook.result.current.changed).toEqual({ id: 'a', revision: '2' });
});

test('changes to several copies are all asked about, one at a time', () => {
  const h = openWithHarness();
  h.open('a');
  h.open('b');
  h.open('c');
  h.emit({ id: 'a', revision: '1' });
  h.emit({ id: 'b', revision: '1' });
  h.emit({ id: 'a', revision: '2' });
  h.emit({ id: 'c', revision: '1' });
  h.emit({ id: 'unknown', revision: '1' });

  const asked: OpenWithChange[] = [];
  while (h.hook.result.current.changed) {
    const change = h.hook.result.current.changed;
    asked.push(change);
    act(() => h.hook.result.current.dismissChanged(change));
  }
  expect(asked).toEqual([
    { id: 'a', revision: '2' },
    { id: 'b', revision: '1' },
    { id: 'c', revision: '1' },
  ]);
});

test('only an uploaded revision is marked synced, and a failed upload asks again', async () => {
  const h = openWithHarness();
  h.open('a');
  h.emit({ id: 'a', revision: '1' });
  const change = h.hook.result.current.changed!;
  act(() => h.hook.result.current.dismissChanged(change));
  expect(h.hook.result.current.changed).toBeNull();

  act(() => h.hook.result.current.retryChanged(change));
  expect(h.hook.result.current.changed).toEqual(change);
  expect(h.openWithApi.markSynced).not.toHaveBeenCalled();

  await act(async () => h.hook.result.current.confirmUploaded(change));
  expect(h.openWithApi.markSynced).toHaveBeenCalledWith('a', '1');
});

test('a closed connection drops its questions but a retry cannot revive them', () => {
  const h = openWithHarness();
  h.open('a');
  h.emit({ id: 'a', revision: '1' });
  const change = h.hook.result.current.changed!;
  h.hook.rerender({ tabs: [] });
  expect(h.hook.result.current.changed).toBeNull();
  act(() => h.hook.result.current.retryChanged(change));
  expect(h.hook.result.current.changed).toBeNull();
  expect(h.openWithApi.stop).toHaveBeenCalledWith('a');
});

test('a reused copy stays with the pane that first opened it', () => {
  const h = openWithHarness();
  h.open('a');
  act(() =>
    h.hook.result.current.setTarget({
      path: '/a.txt',
      connectionId: 'other-session',
      paneId: 'b',
      tabId: 'other-tab',
    }),
  );
  act(() =>
    h.hook.result.current.registerOpened({
      id: 'a',
      localPath: 'C:\\tmp\\a.txt',
      remotePath: '/a.txt',
    }),
  );
  const otherTab = {
    panes: { ...connectedTab.panes, a: { ...connectedTab.panes.a, connectionId: 'other-session' } },
  };
  h.hook.rerender({ tabs: [otherTab] as never[] });
  expect(h.openWithApi.stop).toHaveBeenCalledExactlyOnceWith('a');
  h.emit({ id: 'a', revision: '1' });
  expect(h.hook.result.current.changed).toBeNull();
});

test('an upload finishing or failing cannot consume or replace a newer queued edit', async () => {
  const h = openWithHarness();
  h.open('a');
  h.open('b');
  h.emit({ id: 'a', revision: '1' });
  const uploading = h.hook.result.current.changed!;
  act(() => h.hook.result.current.dismissChanged(uploading));
  h.emit({ id: 'b', revision: '1' });
  h.emit({ id: 'a', revision: '2' });
  await act(async () => h.hook.result.current.confirmUploaded(uploading));
  act(() => h.hook.result.current.retryChanged(uploading));
  const b = h.hook.result.current.changed!;
  expect(b.id).toBe('b');
  act(() => h.hook.result.current.dismissChanged(b));
  expect(h.hook.result.current.changed).toEqual({ id: 'a', revision: '2' });
  act(() => h.hook.result.current.dismissChanged(uploading));
  expect(h.hook.result.current.changed?.revision).toBe('2');
});

test('a refused sync acknowledgement keeps the change retryable', async () => {
  const h = openWithHarness();
  h.open('a');
  h.emit({ id: 'a', revision: '1' });
  const change = h.hook.result.current.changed!;
  act(() => h.hook.result.current.dismissChanged(change));
  h.openWithApi.markSynced.mockResolvedValueOnce({ ok: false, error: 'disk full' });
  await act(async () => h.hook.result.current.confirmUploaded(change));
  expect(h.hook.result.current.changed).toEqual(change);
});

const recovered: RecoveredEdit[] = [
  { name: 'index.html', remotePath: '/www/index.html', savedAt: '2026-09-22T10:00:00Z' },
  { name: 'legacy.txt', remotePath: null, savedAt: '2026-09-22T10:01:00Z' },
];

test('recovered edits are offered at start and stay unless deleted', async () => {
  const recoveryApi = {
    recoveredEdits: vi.fn().mockResolvedValue(recovered),
    revealRecoveredEdits: vi.fn().mockResolvedValue({ ok: true }),
    discardRecoveredEdits: vi.fn().mockResolvedValue({ ok: true }),
  };
  const { result } = renderHook(() => useRecoveredEdits(recoveryApi));
  await waitFor(() => expect(result.current.edits).toEqual(recovered));

  act(() => result.current.reveal());
  expect(recoveryApi.revealRecoveredEdits).toHaveBeenCalled();
  expect(result.current.edits).toHaveLength(2);

  act(() => result.current.later());
  expect(result.current.edits).toEqual([]);
  expect(recoveryApi.discardRecoveredEdits).not.toHaveBeenCalled();
});

test('a failed delete keeps the recovered edits listed', async () => {
  const recoveryApi = {
    recoveredEdits: vi.fn().mockResolvedValue(recovered),
    revealRecoveredEdits: vi.fn(),
    discardRecoveredEdits: vi.fn().mockResolvedValue({ ok: false, error: 'locked' }),
  };
  const { result } = renderHook(() => useRecoveredEdits(recoveryApi));
  await waitFor(() => expect(result.current.edits).toHaveLength(2));
  await act(async () => result.current.discard());
  expect(result.current.edits).toHaveLength(2);
});

test('deleting recovered edits takes a second, explicit step', () => {
  const onDiscard = vi.fn();
  render(
    <RecoveredEditsDialog
      edits={recovered}
      onReveal={vi.fn()}
      onDiscard={onDiscard}
      onLater={vi.fn()}
    />,
  );
  expect(screen.getByText('/www/index.html')).toBeTruthy();
  expect(screen.getByText('recoveredEdits.unknownPath')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'recoveredEdits.discard' }));
  expect(onDiscard).not.toHaveBeenCalled();
  expect(screen.getByText('recoveredEdits.confirmDiscard')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'recoveredEdits.discard' }));
  expect(onDiscard).toHaveBeenCalledTimes(1);
});

test('Escape during discard confirmation returns to the main recovered edits view and keeps focus on safe actions', () => {
  const onLater = vi.fn();
  render(
    <RecoveredEditsDialog
      edits={recovered}
      onReveal={vi.fn()}
      onDiscard={vi.fn()}
      onLater={onLater}
    />,
  );

  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'recoveredEdits.show' }));

  fireEvent.click(screen.getByRole('button', { name: 'recoveredEdits.discard' }));
  expect(screen.getByText('recoveredEdits.confirmDiscard')).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'common.cancel' }));

  fireEvent.keyDown(document, { key: 'Escape' });
  expect(onLater).not.toHaveBeenCalled();
  expect(screen.getByText('recoveredEdits.message')).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'recoveredEdits.show' }));

  fireEvent.keyDown(document, { key: 'Escape' });
  expect(onLater).toHaveBeenCalledTimes(1);
});

test('a save made while an upload runs is asked about after it, not during', () => {
  const h = openWithHarness();
  h.open('a');
  h.open('b');
  h.emit({ id: 'a', revision: '1' });
  const first = h.hook.result.current.changed!;

  // What the dialog does on Upload: it closes, then the upload begins.
  act(() => h.hook.result.current.dismissChanged(first));
  act(() => h.hook.result.current.uploadStarted(first));

  // The editor saves again while that upload is still running. Asking now would
  // only produce a refusal, because a transfer to this file is already active.
  h.emit({ id: 'a', revision: '2' });
  expect(h.hook.result.current.changed).toBeNull();

  // Another copy is not held up by it.
  h.emit({ id: 'b', revision: '1' });
  expect(h.hook.result.current.changed).toEqual({ id: 'b', revision: '1' });
  act(() => h.hook.result.current.dismissChanged({ id: 'b', revision: '1' }));

  act(() => h.hook.result.current.uploadSettled(first));
  expect(h.hook.result.current.changed).toEqual({ id: 'a', revision: '2' });
});

test('an upload that failed releases the copy so its question comes back', () => {
  const h = openWithHarness();
  h.open('a');
  h.emit({ id: 'a', revision: '1' });
  const change = h.hook.result.current.changed!;
  act(() => h.hook.result.current.dismissChanged(change));
  act(() => h.hook.result.current.uploadStarted(change));
  act(() => h.hook.result.current.retryChanged(change));
  expect(h.hook.result.current.changed).toBeNull();

  act(() => h.hook.result.current.uploadSettled(change));
  expect(h.hook.result.current.changed).toEqual(change);
});

test('autoUploadAll uploads saved changes without showing a prompt and waits for an in-flight upload before sending a newer save', async () => {
  let finishFirst!: (_result: { ok: boolean }) => void;
  const uploadCopy = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          finishFirst = resolve;
        }),
    )
    .mockResolvedValueOnce({ ok: true });
  const afterUpload = vi.fn();
  const h = openWithHarness({ autoUploadAll: true, uploadCopy, afterUpload });
  h.open('a');

  h.emit({ id: 'a', revision: '1' });
  expect(h.hook.result.current.changed).toBeNull();
  await waitFor(() => expect(uploadCopy).toHaveBeenCalledTimes(1));

  // A second save made while the first upload runs waits instead of colliding or prompting.
  h.emit({ id: 'a', revision: '2' });
  expect(h.hook.result.current.changed).toBeNull();
  expect(uploadCopy).toHaveBeenCalledTimes(1);

  await act(async () => finishFirst({ ok: true }));
  await waitFor(() => expect(uploadCopy).toHaveBeenCalledTimes(2));
  expect(h.hook.result.current.changed).toBeNull();
  expect(h.openWithApi.markSynced).toHaveBeenNthCalledWith(1, 'a', '1');
  expect(h.openWithApi.markSynced).toHaveBeenNthCalledWith(2, 'a', '2');
  expect(afterUpload).toHaveBeenCalledTimes(2);
});

test('a failed automatic upload falls back to the prompt without looping while other copies keep auto-uploading', async () => {
  const uploadCopy = vi
    .fn()
    .mockResolvedValueOnce({ ok: false })
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ok: true });
  const h = openWithHarness({ autoUploadAll: true, uploadCopy });
  h.open('a');
  h.open('b');

  h.emit({ id: 'a', revision: '1' });
  await waitFor(() => expect(h.hook.result.current.changed).toEqual({ id: 'a', revision: '1' }));
  expect(uploadCopy).toHaveBeenCalledTimes(1);
  expect(h.openWithApi.markSynced).not.toHaveBeenCalled();

  // Another watched file still auto-uploads while file a waits for user confirmation.
  h.emit({ id: 'b', revision: '1' });
  await waitFor(() => expect(h.openWithApi.markSynced).toHaveBeenCalledWith('b', '1'));
  expect(uploadCopy).toHaveBeenCalledTimes(2);
  expect(h.hook.result.current.changed).toEqual({ id: 'a', revision: '1' });

  // Saving a newer revision of file a replaces the failed prompt and uploads automatically.
  h.emit({ id: 'a', revision: '2' });
  await waitFor(() => expect(h.openWithApi.markSynced).toHaveBeenCalledWith('a', '2'));
  expect(uploadCopy).toHaveBeenCalledTimes(3);
  expect(h.hook.result.current.changed).toBeNull();
});

test('per-file automatic upload applies only to that file and resets when its connection closes', async () => {
  const uploadCopy = vi.fn().mockResolvedValue({ ok: true });
  const h = openWithHarness({ autoUploadAll: false, uploadCopy });
  h.open('a');
  h.open('b');

  h.emit({ id: 'a', revision: '1' });
  expect(h.hook.result.current.changed).toEqual({ id: 'a', revision: '1' });

  act(() => {
    h.hook.result.current.setWatchAutoUpload('a', true);
    h.hook.result.current.uploadChanged({ id: 'a', revision: '1' });
  });
  await waitFor(() => expect(h.openWithApi.markSynced).toHaveBeenCalledWith('a', '1'));

  // Subsequent saves of file a upload without asking, while file b still asks.
  h.emit({ id: 'a', revision: '2' });
  h.emit({ id: 'b', revision: '1' });
  await waitFor(() => expect(h.openWithApi.markSynced).toHaveBeenCalledWith('a', '2'));
  expect(h.hook.result.current.changed).toEqual({ id: 'b', revision: '1' });
  expect(uploadCopy).toHaveBeenCalledTimes(2);
});

test('OpenWithChangedPrompt passes the per-file auto-upload choice only on Upload, not on Later', () => {
  const onUpload = vi.fn();
  const onLater = vi.fn();
  const { rerender, unmount } = render(
    <OpenWithChangedPrompt
      change={{ id: 'a', revision: '1' }}
      name="index.html"
      initialAutoUpload={false}
      showAutoUploadOption={true}
      onUpload={onUpload}
      onLater={onLater}
    />,
  );

  const checkbox = screen.getByRole<HTMLInputElement>('checkbox', {
    name: 'openWithChanged.autoUploadFile',
  });
  expect(checkbox.checked).toBe(false);
  fireEvent.click(checkbox);
  expect(checkbox.checked).toBe(true);

  // Saving another revision of the same file while the prompt is open keeps the user's tick.
  rerender(
    <OpenWithChangedPrompt
      change={{ id: 'a', revision: '2' }}
      name="index.html"
      initialAutoUpload={false}
      showAutoUploadOption={true}
      onUpload={onUpload}
      onLater={onLater}
    />,
  );
  expect(
    screen.getByRole<HTMLInputElement>('checkbox', { name: 'openWithChanged.autoUploadFile' })
      .checked,
  ).toBe(true);

  // Dismissing with Later does not call onUpload.
  fireEvent.click(screen.getByRole('button', { name: 'recoveredEdits.later' }));
  expect(onLater).toHaveBeenCalledWith({ id: 'a', revision: '2' });
  expect(onUpload).not.toHaveBeenCalled();
  unmount();

  // Confirming Upload sends the checked flag; global auto-upload hides the redundant checkbox.
  const { rerender: rerenderSecond } = render(
    <OpenWithChangedPrompt
      change={{ id: 'a', revision: '3' }}
      name="index.html"
      initialAutoUpload={false}
      showAutoUploadOption={true}
      onUpload={onUpload}
      onLater={onLater}
    />,
  );
  fireEvent.click(screen.getByRole('checkbox', { name: 'openWithChanged.autoUploadFile' }));
  fireEvent.click(screen.getByRole('button', { name: 'common.upload' }));
  expect(onUpload).toHaveBeenCalledWith({ id: 'a', revision: '3' }, true);

  rerenderSecond(
    <OpenWithChangedPrompt
      change={{ id: 'a', revision: '4' }}
      name="index.html"
      initialAutoUpload={false}
      showAutoUploadOption={false}
      onUpload={onUpload}
      onLater={onLater}
    />,
  );
  expect(screen.queryByRole('checkbox', { name: 'openWithChanged.autoUploadFile' })).toBeNull();
});

test('OpenWithChangedPrompt resets per-file auto-upload when advancing to another file without unmounting the modal overlay', () => {
  const onUpload = vi.fn();
  const { container, rerender } = render(
    <OpenWithChangedPrompt
      change={{ id: 'a', revision: '1' }}
      name="first.html"
      initialAutoUpload={false}
      showAutoUploadOption={true}
      onUpload={onUpload}
      onLater={vi.fn()}
    />,
  );
  const overlayBefore = container.querySelector('.modal-overlay');
  const checkbox = screen.getByRole<HTMLInputElement>('checkbox', {
    name: 'openWithChanged.autoUploadFile',
  });
  fireEvent.click(checkbox);
  expect(checkbox.checked).toBe(true);

  rerender(
    <OpenWithChangedPrompt
      change={{ id: 'b', revision: '1' }}
      name="second.html"
      initialAutoUpload={false}
      showAutoUploadOption={true}
      onUpload={onUpload}
      onLater={vi.fn()}
    />,
  );
  expect(container.querySelector('.modal-overlay')).toBe(overlayBefore);
  expect(
    screen.getByRole<HTMLInputElement>('checkbox', { name: 'openWithChanged.autoUploadFile' })
      .checked,
  ).toBe(false);
});

test('a delayed failed markSynced settles before a newer queued save starts so the stale revision never resurfaces', async () => {
  let resolveMarkSynced!: (_result: { ok: boolean; error?: string }) => void;
  const uploadCopy = vi.fn().mockResolvedValue({ ok: true });
  const h = openWithHarness({ autoUploadAll: true, uploadCopy });
  h.openWithApi.markSynced.mockImplementationOnce(
    () =>
      new Promise<{ ok: boolean; error?: string }>((resolve) => {
        resolveMarkSynced = resolve;
      }),
  );
  h.open('a');

  h.emit({ id: 'a', revision: '1' });
  await waitFor(() => expect(h.openWithApi.markSynced).toHaveBeenCalledWith('a', '1'));
  // A newer revision arrives while rev 1 is still waiting for markSynced.
  h.emit({ id: 'a', revision: '2' });
  expect(uploadCopy).toHaveBeenCalledTimes(1);

  await act(async () => resolveMarkSynced({ ok: false, error: 'disk full' }));
  await waitFor(() => expect(h.openWithApi.markSynced).toHaveBeenCalledWith('a', '2'));
  expect(uploadCopy).toHaveBeenCalledTimes(2);
  expect(h.hook.result.current.changed).toBeNull();
});

test('disconnecting in the same commit as a queued save does not start an automatic upload', () => {
  const uploadCopy = vi.fn().mockResolvedValue({ ok: true });
  const h = openWithHarness({ autoUploadAll: false, uploadCopy });
  h.open('a');
  h.emit({ id: 'a', revision: '1' });

  h.hook.rerender({ tabs: [], options: { autoUploadAll: true, uploadCopy } });
  expect(h.openWithApi.stop).toHaveBeenCalledWith('a');
  expect(uploadCopy).not.toHaveBeenCalled();
  expect(h.hook.result.current.changed).toBeNull();
});

test('uploadChanged defers re-prompting when the same target is alreadyRunning until it settles', async () => {
  const { setTransfersStore, resetTransfersStoreForTests } =
    await import('../../../src/features/transfers/transferStore.ts');
  resetTransfersStoreForTests();
  try {
    setTransfersStore(() => ({
      active1: {
        id: 'active1',
        direction: 'up',
        name: 'a.txt',
        connectionId: 'session',
        protocol: 'sftp',
        localFile: 'C:\\tmp\\a.txt',
        remoteTarget: '/a.txt',
        status: 'progress',
        bytes: 10,
        total: 100,
        startedAt: 0,
      },
    }));
    const uploadCopy = vi.fn().mockResolvedValue({ ok: false, alreadyRunning: true });
    const h = openWithHarness({ autoUploadAll: false, uploadCopy });
    h.open('a');
    h.emit({ id: 'a', revision: '1' });
    expect(h.hook.result.current.changed).toEqual({ id: 'a', revision: '1' });

    await act(async () => {
      h.hook.result.current.uploadChanged({ id: 'a', revision: '1' });
      await Promise.resolve();
    });
    // Must not immediately re-open the modal in a loop while the transfer is still running.
    expect(h.hook.result.current.changed).toBeNull();

    // Once the active transfer finishes, the deferred change is offered again.
    act(() => {
      setTransfersStore((prev) => ({
        ...prev,
        active1: { ...prev.active1!, status: 'done' },
      }));
    });
    await waitFor(() => expect(h.hook.result.current.changed).toEqual({ id: 'a', revision: '1' }));
  } finally {
    resetTransfersStoreForTests();
  }
});

test('uploadChanged re-prompts when alreadyRunning settles immediately, on rejection, or without an upload handler', async () => {
  const { resetTransfersStoreForTests } =
    await import('../../../src/features/transfers/transferStore.ts');
  resetTransfersStoreForTests();

  // alreadyRunning with no active transfer remaining re-queues immediately.
  const uploadCopy = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, alreadyRunning: true })
    .mockRejectedValueOnce(new Error('network lost'));
  const h = openWithHarness({ autoUploadAll: false, uploadCopy });
  h.open('a');
  h.emit({ id: 'a', revision: '1' });

  await act(async () => {
    h.hook.result.current.uploadChanged({ id: 'a', revision: '1' });
    await Promise.resolve();
  });
  await waitFor(() => expect(h.hook.result.current.changed).toEqual({ id: 'a', revision: '1' }));

  // A rejected uploadCopy falls back to the confirmation prompt and disconnecting clears manual state.
  await act(async () => {
    h.hook.result.current.uploadChanged({ id: 'a', revision: '1' });
    await Promise.resolve();
  });
  await waitFor(() => expect(h.hook.result.current.changed).toEqual({ id: 'a', revision: '1' }));

  h.hook.rerender({ tabs: [] });
  expect(h.hook.result.current.changed).toBeNull();

  // markSynced rejection also re-queues the change; missing uploadCopy falls back safely.
  const h2 = openWithHarness();
  h2.open('b');
  h2.emit({ id: 'b', revision: '1' });
  act(() => h2.hook.result.current.uploadChanged({ id: 'b', revision: '1' }));
  expect(h2.hook.result.current.changed).toEqual({ id: 'b', revision: '1' });

  act(() => h2.hook.result.current.dismissChanged({ id: 'b', revision: '1' }));
  h2.openWithApi.markSynced.mockRejectedValueOnce(new Error('ipc lost'));
  await act(async () => h2.hook.result.current.confirmUploaded({ id: 'b', revision: '1' }));
  await waitFor(() => expect(h2.hook.result.current.changed).toEqual({ id: 'b', revision: '1' }));
});

test('unmounting while a deferred alreadyRunning upload is waiting cleans up its store subscription', async () => {
  const { setTransfersStore, resetTransfersStoreForTests } =
    await import('../../../src/features/transfers/transferStore.ts');
  resetTransfersStoreForTests();
  try {
    setTransfersStore(() => ({
      active1: {
        id: 'active1',
        direction: 'up',
        name: 'a.txt',
        connectionId: 'session',
        protocol: 'sftp',
        localFile: 'C:\\tmp\\a.txt',
        remoteTarget: '/a.txt',
        status: 'progress',
        bytes: 10,
        total: 100,
        startedAt: 0,
      },
    }));
    const uploadCopy = vi.fn().mockResolvedValue({ ok: false, alreadyRunning: true });
    const h = openWithHarness({ autoUploadAll: false, uploadCopy });
    h.open('a');
    h.emit({ id: 'a', revision: '1' });

    await act(async () => {
      h.hook.result.current.uploadChanged({ id: 'a', revision: '1' });
      await Promise.resolve();
    });
    expect(h.hook.result.current.changed).toBeNull();

    h.hook.unmount();
  } finally {
    resetTransfersStoreForTests();
  }
});
