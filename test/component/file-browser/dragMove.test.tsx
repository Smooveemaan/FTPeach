import { act, fireEvent, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { useDragMove } from '../../../src/features/file-browser/components/useDragMove.ts';
import { resolveDropAction } from '../../../src/features/file-browser/components/dropAction.ts';
import { makePane } from '../../../src/features/file-browser/panes/paneModel.ts';
import { dropDestinationPath } from '../../../src/shared/paths.ts';

const source = {
  ...makePane('a', 'local'),
  path: 'C:\\work',
  entries: [{ name: 'folder', isDirectory: true, size: 0 }],
};
const target = { ...makePane('b', 'local'), path: 'C:\\other' };
const remote = {
  ...makePane('b', 'remote'),
  status: 'connected' as const,
  connectionId: 'session',
  path: '/remote',
};
const keys = { ctrlKey: false, shiftKey: false };
afterEach(() => {
  document.body.replaceChildren();
  document.body.classList.remove('drag-move-active');
});

test('default actions, modifiers and unsupported moves are consistent', () => {
  expect(resolveDropAction(source, target, null, ['folder'], keys)).toBe('move');
  expect(resolveDropAction(source, target, null, ['folder'], { ...keys, ctrlKey: true })).toBe(
    'copy',
  );
  expect(resolveDropAction(source, remote, 'child', ['folder'], keys)).toBe('copy');
  expect(resolveDropAction(remote, source, null, ['folder'], keys)).toBe('copy');
  expect(resolveDropAction(source, remote, null, ['folder'], { ...keys, shiftKey: true })).toBe(
    'invalid',
  );
  expect(resolveDropAction(remote, { ...remote, path: '/other' }, null, ['file'], keys)).toBe(
    'invalid',
  );
  expect(
    resolveDropAction(
      { ...remote, entries: source.entries },
      { ...remote, path: '/other' },
      null,
      ['folder'],
      keys,
    ),
  ).toBe('move');
  expect(
    resolveDropAction(remote, { ...remote, connectionId: 'other' }, null, ['folder'], keys),
  ).toBe('copy');
  expect(
    resolveDropAction(source, target, null, ['folder'], { ctrlKey: true, shiftKey: true }),
  ).toBe('invalid');
  expect(resolveDropAction(source, { ...remote, status: 'idle' }, null, ['folder'], keys)).toBe(
    'invalid',
  );
});

test('with no modifier a drop onto another disk copies, like Explorer', () => {
  const other = { ...target, path: 'D:\\data' };
  expect(resolveDropAction(source, other, null, ['folder'], keys)).toBe('copy');
  expect(resolveDropAction(source, other, null, ['folder'], { ...keys, shiftKey: true })).toBe(
    'move',
  );
  expect(resolveDropAction(source, target, 'D:\\data', ['folder'], keys)).toBe('copy');
  const share = { ...source, path: '\\\\nas\\one\\work' };
  const sameShare = { ...target, path: '\\\\nas\\one\\x' };
  const otherShare = { ...target, path: '\\\\nas\\two' };
  expect(resolveDropAction(share, sameShare, null, ['folder'], keys)).toBe('move');
  expect(resolveDropAction(share, otherShare, null, ['folder'], keys)).toBe('copy');
});

test('same directory, self and descendants are rejected across panes and breadcrumbs', () => {
  for (const path of ['c:\\WORK', 'C:\\work\\folder', 'C:\\work\\folder\\child']) {
    expect(resolveDropAction(source, target, path, ['folder'], keys)).toBe('invalid');
  }
  expect(resolveDropAction(source, source, 'C:\\', ['folder'], keys)).toBe('move');
  expect(dropDestinationPath('remote', '/a/b', '/a')).toBe('/a');
  expect(dropDestinationPath('local', 'C:\\a\\b', 'C:\\a')).toBe('C:\\a');
});

function start(button = 0) {
  document.body.innerHTML =
    '<div class="pane" data-side="a"><div class="pane-list" data-side="a"><div class="row" data-name="folder"></div></div><span data-drop-path="C:\\">root</span></div><div class="pane" data-side="b"><span data-drop-path="C:\\other">other</span></div>';
  const drop = vi.fn();
  const hook = renderHook(() =>
    useDragMove(drop, {
      resolveAction: (a, b, folder, names, modifiers) =>
        resolveDropAction(
          a === 'a' ? source : target,
          b === 'a' ? source : target,
          folder,
          names,
          modifiers,
        ),
    }),
  );
  act(() =>
    hook.result.current.startDrag('a', ['folder'], { name: 'folder', isDirectory: true }, {
      button,
      clientX: 0,
      clientY: 0,
    } as ReactMouseEvent),
  );
  const crumb = document.querySelector<HTMLElement>('[data-side="b"] [data-drop-path]')!;
  fireEvent.mouseMove(crumb, { clientX: 40, clientY: 40 });
  return { ...hook, drop, crumb };
}

test('breadcrumb highlights, modifier updates without moving, and drop uses Copy', () => {
  const { result, crumb, drop } = start();
  expect(result.current.dragInfo?.action).toBe('move');
  expect(crumb.classList.contains('drag-target')).toBe(true);
  expect(document.querySelector('.drag-source-row')).toBeNull();
  fireEvent.keyDown(document, { key: 'Control', ctrlKey: true });
  expect(result.current.dragInfo?.action).toBe('copy');
  fireEvent.mouseUp(crumb, { ctrlKey: true });
  expect(drop).toHaveBeenCalledWith(
    expect.objectContaining({ targetFolder: 'C:\\other', isMove: false }),
  );
  expect(crumb.classList.contains('drag-target')).toBe(false);
});

test('invalid modifiers clear highlight and never submit a drop', () => {
  const { result, crumb, drop } = start();
  fireEvent.keyDown(document, { key: 'Shift', ctrlKey: true, shiftKey: true });
  expect(result.current.dragInfo?.action).toBe('invalid');
  expect(crumb.classList.contains('drag-target')).toBe(false);
  fireEvent.mouseUp(crumb, { ctrlKey: true, shiftKey: true });
  expect(drop).not.toHaveBeenCalled();
});

test('own background has no action and Escape clears the address highlight', () => {
  const { result, crumb, drop } = start();
  fireEvent.mouseMove(document.querySelector('.pane-list')!, { clientX: 40, clientY: 40 });
  expect(result.current.dragInfo?.action).toBeNull();
  fireEvent.mouseMove(crumb, { clientX: 40, clientY: 40 });
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(result.current.dragInfo).toBeNull();
  expect(crumb.classList.contains('drag-target')).toBe(false);
  expect(drop).not.toHaveBeenCalled();
});

test('a right drag opens the drop menu instead of dropping, and its items drop', () => {
  const { result, crumb, drop } = start(2);
  fireEvent.mouseUp(crumb, { button: 0 });
  expect(result.current.dropMenu).toBeNull();
  fireEvent.mouseUp(crumb, { button: 2, clientX: 40, clientY: 40 });
  expect(drop).not.toHaveBeenCalled();
  const menu = result.current.dropMenu!;
  expect(menu).toMatchObject({ x: 40, y: 40, canMove: true });
  act(() => menu.drop(true));
  expect(drop).toHaveBeenCalledWith(
    expect.objectContaining({ targetFolder: 'C:\\other', isMove: true }),
  );
  act(() => result.current.closeDropMenu());
  expect(result.current.dropMenu).toBeNull();
});

test.each([false, true])('native return highlights its destination; cancelled=%s', (cancelled) => {
  const { result, crumb, drop } = start();
  const original = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => crumb });
  try {
    act(() => result.current.beginNativeDrag());
    act(() => result.current.nativeMotion({ x: 20, y: 20, ended: false, cancelled: false }));
    expect(crumb.classList.contains('drag-target')).toBe(true);
    expect(result.current.dragInfo).toBeNull();
    fireEvent.mouseUp(crumb);
    expect(drop).not.toHaveBeenCalled();
    act(() => result.current.nativeMotion({ x: 20, y: 20, ended: true, cancelled }));
    expect(drop).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    if (!cancelled)
      expect(drop).toHaveBeenCalledWith(
        expect.objectContaining({ isMove: false, targetFolder: 'C:\\other' }),
      );
    expect(crumb.classList.contains('drag-target')).toBe(false);
    act(() => result.current.nativeMotion({ x: 20, y: 20, ended: true, cancelled: false }));
    expect(drop).toHaveBeenCalledTimes(cancelled ? 0 : 1);
  } finally {
    if (original) Object.defineProperty(document, 'elementFromPoint', original);
    else Reflect.deleteProperty(document, 'elementFromPoint');
  }
});

test('native drop outside the window never starts an internal transfer', () => {
  const { result, drop } = start();
  const original = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => null });
  try {
    act(() => result.current.beginNativeDrag());
    act(() => result.current.nativeMotion({ x: -10, y: -10, ended: true, cancelled: false }));
    expect(drop).not.toHaveBeenCalled();
    expect(result.current.dragInfo).toBeNull();
  } finally {
    if (original) Object.defineProperty(document, 'elementFromPoint', original);
    else Reflect.deleteProperty(document, 'elementFromPoint');
  }
});

test('returning a native drag to its source directory is rejected', () => {
  const { result, crumb, drop } = start();
  crumb.dataset.dropPath = source.path;
  const original = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => crumb });
  try {
    act(() => result.current.beginNativeDrag());
    act(() => result.current.nativeMotion({ x: 20, y: 20, ended: false, cancelled: false }));
    expect(crumb.classList.contains('drag-target')).toBe(false);
    act(() => result.current.nativeMotion({ x: 20, y: 20, ended: true, cancelled: false }));
    expect(drop).not.toHaveBeenCalled();
  } finally {
    if (original) Object.defineProperty(document, 'elementFromPoint', original);
    else Reflect.deleteProperty(document, 'elementFromPoint');
  }
});

test('leaving the window clears a retained row target and modifier keys cannot restore it', () => {
  const { result, crumb, drop } = start();
  fireEvent.mouseMove(crumb, { clientX: -10, clientY: 40 });
  expect(crumb.classList.contains('drag-target')).toBe(false);
  expect(result.current.dragInfo).toBeNull();
  fireEvent.keyDown(document, { key: 'Control', ctrlKey: true });
  expect(crumb.classList.contains('drag-target')).toBe(false);
  act(() => result.current.cancelDrag());
  expect(drop).not.toHaveBeenCalled();
});

test('native handoff clears the old highlight before any native pointer event arrives', () => {
  const { result, crumb } = start();
  act(() => result.current.beginNativeDrag());
  expect(crumb.classList.contains('drag-target')).toBe(false);
  expect(result.current.dragInfo).toBeNull();
});

test('unmounting during a drag clears highlights and drag body classes', () => {
  const { crumb, unmount } = start();
  unmount();
  expect(crumb.classList.contains('drag-target')).toBe(false);
  expect(document.body.classList.contains('drag-move-active')).toBe(false);
});

test('auto-scroll at list edge updates folder target under a stationary pointer', () => {
  const rafCallbacks: FrameRequestCallback[] = [];
  const origRaf = window.requestAnimationFrame;
  const origCancel = window.cancelAnimationFrame;
  const origElementFromPoint = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  window.requestAnimationFrame = (cb) => {
    rafCallbacks.push(cb);
    return rafCallbacks.length;
  };
  window.cancelAnimationFrame = () => {};

  document.body.innerHTML =
    '<div class="pane" data-side="a"><div class="pane-list" data-side="a"><div class="row" data-name="folder"></div></div></div>' +
    '<div class="pane" data-side="b"><div class="pane-list" data-side="b"><div class="row is-dir" data-name="sub1"></div><div class="row is-dir" data-name="sub2"></div></div></div>';
  const listB = document.querySelector<HTMLElement>('.pane-list[data-side="b"]')!;
  const sub1 = listB.querySelector<HTMLElement>('[data-name="sub1"]')!;
  const sub2 = listB.querySelector<HTMLElement>('[data-name="sub2"]')!;
  listB.getBoundingClientRect = () => ({
    top: 0,
    bottom: 200,
    left: 0,
    right: 300,
    width: 300,
    height: 200,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  for (const row of [sub1, sub2]) {
    row.style.setProperty('--name-cell-width', '200');
    row.getBoundingClientRect = () => ({
      top: 180,
      bottom: 200,
      left: 0,
      right: 300,
      width: 300,
      height: 20,
      x: 0,
      y: 180,
      toJSON: () => ({}),
    });
  }
  let underPointer: Element = sub1;
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: () => underPointer,
  });

  const drop = vi.fn();
  const hook = renderHook(() =>
    useDragMove(drop, {
      resolveAction: () => 'move',
    }),
  );

  try {
    act(() =>
      hook.result.current.startDrag('a', ['folder'], { name: 'folder', isDirectory: true }, {
        button: 0,
        clientX: 10,
        clientY: 10,
      } as ReactMouseEvent),
    );
    fireEvent.mouseMove(sub1, { clientX: 50, clientY: 190 });
    expect(sub1.classList.contains('drag-target')).toBe(true);
    expect(sub2.classList.contains('drag-target')).toBe(false);

    // Simulate scrolling revealing sub2 under the stationary pointer.
    underPointer = sub2;
    const tick = rafCallbacks.pop();
    expect(tick).toBeDefined();
    act(() => tick!(16));

    expect(sub2.classList.contains('drag-target')).toBe(true);
    expect(sub1.classList.contains('drag-target')).toBe(false);
  } finally {
    hook.unmount();
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCancel;
    if (origElementFromPoint)
      Object.defineProperty(document, 'elementFromPoint', origElementFromPoint);
    else Reflect.deleteProperty(document, 'elementFromPoint');
  }
});

test('dragging a folder over its own row stays active without forbidden state, while other folders remain valid targets', () => {
  const paneA = {
    ...makePane('a', 'local'),
    path: 'C:\\work',
    entries: [
      { name: 'folder', isDirectory: true, size: 0 },
      { name: 'other', isDirectory: true, size: 0 },
    ],
  };
  const paneB = {
    ...makePane('b', 'local'),
    path: 'C:\\other',
    entries: [{ name: 'folder', isDirectory: true, size: 0 }],
  };
  document.body.innerHTML =
    '<div class="pane" data-side="a"><div class="pane-list" data-side="a">' +
    '<div class="row is-dir" data-name="folder"></div>' +
    '<div class="row is-dir" data-name="other"></div>' +
    '</div></div>' +
    '<div class="pane" data-side="b"><div class="pane-list" data-side="b">' +
    '<div class="row is-dir" data-name="folder"></div>' +
    '</div></div>';

  const rowAFolder = document.querySelector<HTMLElement>('[data-side="a"] [data-name="folder"]')!;
  const rowAOther = document.querySelector<HTMLElement>('[data-side="a"] [data-name="other"]')!;
  const rowBFolder = document.querySelector<HTMLElement>('[data-side="b"] [data-name="folder"]')!;
  for (const row of [rowAFolder, rowAOther, rowBFolder]) {
    row.style.setProperty('--name-cell-width', '200');
    row.getBoundingClientRect = () => ({
      top: 0,
      bottom: 24,
      left: 0,
      right: 300,
      width: 300,
      height: 24,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
  }

  const drop = vi.fn();
  const { result } = renderHook(() =>
    useDragMove(drop, {
      resolveAction: (fromSide, toSide, folder, names, modifiers) =>
        resolveDropAction(
          fromSide === 'a' ? paneA : paneB,
          toSide === 'a' ? paneA : paneB,
          folder,
          names,
          modifiers,
        ),
    }),
  );

  // Start dragging 'folder' and move past the drag threshold while still inside its own name cell.
  act(() =>
    result.current.startDrag('a', ['folder'], { name: 'folder', isDirectory: true }, {
      button: 0,
      clientX: 20,
      clientY: 12,
    } as ReactMouseEvent),
  );
  fireEvent.mouseMove(rowAFolder, { clientX: 30, clientY: 12 });
  expect(result.current.dragInfo).toMatchObject({
    name: 'folder',
    isDir: true,
    isValidTarget: true,
    action: null,
  });
  expect(document.body.classList.contains('drag-drop-forbidden')).toBe(false);
  expect(rowAFolder.classList.contains('drag-target')).toBe(false);

  // Moving to another folder in the same pane targets it normally.
  fireEvent.mouseMove(rowAOther, { clientX: 30, clientY: 12 });
  expect(result.current.dragInfo?.action).toBe('move');
  expect(rowAOther.classList.contains('drag-target')).toBe(true);

  // A same-named folder in the other pane is a distinct destination and stays valid.
  fireEvent.mouseMove(rowBFolder, { clientX: 30, clientY: 12 });
  expect(result.current.dragInfo?.action).toBe('move');
  expect(rowBFolder.classList.contains('drag-target')).toBe(true);

  // Returning to its own row clears target glow and releasing there does not drop.
  fireEvent.mouseMove(rowAFolder, { clientX: 30, clientY: 12 });
  expect(result.current.dragInfo?.action).toBeNull();
  expect(rowBFolder.classList.contains('drag-target')).toBe(false);
  fireEvent.mouseUp(rowAFolder, { button: 0, clientX: 30, clientY: 12 });
  expect(drop).not.toHaveBeenCalled();

  // Multi-selection: hovering any dragged folder in the source pane stays neutral too.
  act(() =>
    result.current.startDrag('a', ['folder', 'other'], { name: 'folder', isDirectory: true }, {
      button: 2,
      clientX: 20,
      clientY: 12,
    } as ReactMouseEvent),
  );
  fireEvent.mouseMove(rowAOther, { clientX: 30, clientY: 12 });
  expect(result.current.dragInfo).toMatchObject({
    count: 2,
    isValidTarget: true,
    action: null,
  });
  expect(document.body.classList.contains('drag-drop-forbidden')).toBe(false);
  fireEvent.mouseUp(rowAOther, { button: 2, clientX: 30, clientY: 12 });
  expect(result.current.dropMenu).toBeNull();
  expect(drop).not.toHaveBeenCalled();
});

test('macOS right-drag opens the drop menu using Option as the copy modifier', () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)' },
  });
  try {
    const macSource = {
      ...makePane('a', 'local'),
      path: '/Users/demo/work',
      volumeId: 'dev:1',
      entries: [{ name: 'folder', isDirectory: true, size: 0 }],
    };
    const macTarget = {
      ...makePane('b', 'local'),
      path: '/Users/demo/other',
      volumeId: 'dev:1',
    };
    document.body.innerHTML =
      '<div class="pane" data-side="a"><div class="pane-list" data-side="a"><div class="row" data-name="folder"></div></div></div>' +
      '<div class="pane" data-side="b"><span data-drop-path="/Users/demo/other">other</span></div>';
    const drop = vi.fn();
    const { result } = renderHook(() =>
      useDragMove(drop, {
        resolveAction: (a, b, folder, names, modifiers) =>
          resolveDropAction(
            a === 'a' ? macSource : macTarget,
            b === 'a' ? macSource : macTarget,
            folder,
            names,
            modifiers,
            'macos',
          ),
      }),
    );
    act(() =>
      result.current.startDrag('a', ['folder'], { name: 'folder', isDirectory: true }, {
        button: 2,
        clientX: 0,
        clientY: 0,
      } as ReactMouseEvent),
    );
    const crumb = document.querySelector<HTMLElement>('[data-side="b"] [data-drop-path]')!;
    fireEvent.mouseMove(crumb, { clientX: 40, clientY: 40 });
    fireEvent.mouseUp(crumb, { button: 2, clientX: 40, clientY: 40 });
    expect(result.current.dropMenu).toMatchObject({ x: 40, y: 40, canMove: true });
    act(() => result.current.dropMenu!.drop(false));
    expect(drop).toHaveBeenCalledWith(
      expect.objectContaining({ targetFolder: '/Users/demo/other', isMove: false }),
    );
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  }
});

test('POSIX drops onto another volume, mount-point folder row, or cross-volume breadcrumb default to copy', () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    for (const [platform, userAgent] of [
      ['macos', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'],
      ['linux', 'Mozilla/5.0 (X11; Linux x86_64)'],
    ] as const) {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { userAgent },
      });
      const home = {
        ...makePane('a', 'local'),
        path: '/Users/demo/work',
        volumeId: 'dev:100',
        entries: [{ name: 'notes.txt', isDirectory: false, size: 12 }],
      };
      const sameDisk = {
        ...makePane('b', 'local'),
        path: '/Users/demo/other',
        volumeId: 'dev:100',
      };
      const externalDisk = {
        ...makePane('b', 'local'),
        path: '/Volumes/USB',
        volumeId: 'dev:200',
        ancestorVolumes: { '/Volumes': 'dev:100', '/': 'dev:100' },
      };
      const volumesDir = {
        ...makePane('b', 'local'),
        path: '/Volumes',
        volumeId: 'dev:100',
        entries: [{ name: 'USB', isDirectory: true, size: 0, volumeId: 'dev:200' }],
      };

      // Same volume moves by default; copy modifier copies.
      expect(resolveDropAction(home, sameDisk, null, ['notes.txt'], keys, platform)).toBe('move');
      const copyKeys =
        platform === 'macos'
          ? { ctrlKey: false, shiftKey: false, altKey: true }
          : { ctrlKey: true, shiftKey: false, altKey: false };
      expect(resolveDropAction(home, sameDisk, null, ['notes.txt'], copyKeys, platform)).toBe(
        'copy',
      );

      // Different mounted volume copies by default; Shift explicitly moves.
      expect(resolveDropAction(home, externalDisk, null, ['notes.txt'], keys, platform)).toBe(
        'copy',
      );
      expect(
        resolveDropAction(
          home,
          externalDisk,
          null,
          ['notes.txt'],
          { ...keys, shiftKey: true },
          platform,
        ),
      ).toBe('move');

      // Dropping onto a mount-point directory row inside /Volumes copies by default.
      expect(resolveDropAction(home, volumesDir, 'USB', ['notes.txt'], keys, platform)).toBe(
        'copy',
      );

      // Dropping from a mounted volume onto a parent breadcrumb on the host volume copies by default.
      const fromUsb = {
        ...externalDisk,
        path: '/Volumes/USB/sub',
        entries: [{ name: 'photo.jpg', isDirectory: false, size: 100 }],
      };
      expect(resolveDropAction(fromUsb, fromUsb, '/Volumes', ['photo.jpg'], keys, platform)).toBe(
        'copy',
      );
      expect(resolveDropAction(fromUsb, fromUsb, '/', ['photo.jpg'], keys, platform)).toBe('copy');
      expect(
        resolveDropAction(fromUsb, fromUsb, '/Volumes/USB', ['photo.jpg'], keys, platform),
      ).toBe('move');
    }
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  }
});

test('Windows verbatim paths match normalized volumeId for same-volume moves', () => {
  const src = { ...source, volumeId: 'c:' };
  const dst = { ...target, volumeId: 'c:' };
  expect(resolveDropAction(src, dst, '\\\\?\\C:\\other', ['folder'], keys, 'windows')).toBe('move');
  const uncSrc = { ...source, path: '\\\\nas\\one\\work', volumeId: '//nas/one' };
  const uncDst = { ...target, path: '\\\\nas\\one\\dest', volumeId: '//nas/one' };
  expect(
    resolveDropAction(uncSrc, uncDst, '\\\\?\\UNC\\nas\\one\\dest', ['folder'], keys, 'windows'),
  ).toBe('move');
});
