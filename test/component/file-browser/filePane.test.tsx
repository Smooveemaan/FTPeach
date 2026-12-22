import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { FilePane } from '../../../src/features/file-browser/index.ts';
import type { FilePaneProps } from '../../../src/features/file-browser/FilePane.tsx';
import * as fileListModel from '../../../src/features/file-browser/components/fileListModel.ts';
import * as platform from '../../../src/platform/os.ts';
import { tauriApi } from '../../../src/platform/tauriApi.ts';
import type { FileEntry } from '../../../src/shared/paneContracts.ts';

vi.mock('react-i18next', async (importOriginal) => {
  const stableT = (key: string) => key;
  return {
    ...(await importOriginal()),
    useTranslation: () => ({ t: stableT }),
  };
});

const entries: FileEntry[] = [
  { name: 'Zoo.txt', isDirectory: false, size: 30 },
  { name: 'Alpha', isDirectory: true, size: 0 },
  { name: 'beta.txt', isDirectory: false, size: 10 },
];

function renderPane(overrides: Partial<FilePaneProps> = {}) {
  const props = {
    side: 'a',
    kind: 'local',
    title: 'Computer',
    crumbs: [{ label: 'root', path: '/' }],
    entries,
    selectedNames: new Set<string>(),
    onCrumbClick: vi.fn(),
    onSelectionChange: vi.fn(),
    onRowDoubleClick: vi.fn(),
    loading: false,
    disconnected: false,
    onDropFiles: vi.fn(),
    dragMoveStart: vi.fn(),
    outboundDragRef: { current: false },
    onRename: vi.fn(async () => {}),
    onDeleteSelected: vi.fn(),
    onMoveTo: vi.fn(),
    onNavigateUp: vi.fn(),
    onNavigateBack: vi.fn(),
    onNavigateForward: vi.fn(),
    onNavigateHome: vi.fn(),
    onNewFolder: vi.fn(),
    onNewFile: vi.fn(),
    onCopyToOtherPane: vi.fn(),
    onCopySelection: vi.fn(),
    onCutSelection: vi.fn(),
    onPaste: vi.fn(),
    onPathSubmit: vi.fn(),
    getContextMenuItems: vi.fn(() => []),
    availableColumns: ['size'],
    visibleColumns: ['size'],
    columnWidths: {},
    ...overrides,
  } satisfies FilePaneProps;
  return { ...render(<FilePane {...props} />), props };
}

function requireHtml(element: Element | null): HTMLElement {
  if (!(element instanceof HTMLElement)) throw new Error('Expected an HTML element');
  return element;
}

describe('FilePane interactions', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    window.api = {
      ...tauriApi,
      fsLocal: {
        ...tauriApi.fsLocal,
        onOsDragDrop: vi.fn(() => vi.fn()),
        setDropAllowed: vi.fn(),
        pathForFile: vi.fn((file: File) => `C:\\drop\\${file.name}`),
        isDir: vi.fn(async () => false),
      },
    };
  });

  test.each(['macos', 'windows', 'linux'] as const)(
    'external breadcrumb drop on %s highlights the segment and copies once',
    (os) => {
      vi.spyOn(platform, 'hostPlatform').mockReturnValue(os);
      const { container, props } = renderPane({
        crumbs: [{ label: 'parent', path: 'C:\\parent' }],
      });
      const crumb = requireHtml(container.querySelector('[data-drop-path]'));
      const file = new File(['hello'], 'hello.txt');
      const dataTransfer = { dropEffect: 'none', files: [file], items: [] };
      fireEvent.dragOver(crumb, { dataTransfer, clientX: 40, clientY: 40 });
      expect(dataTransfer.dropEffect).toBe('copy');
      expect(crumb.classList.contains('drag-target')).toBe(true);
      expect(container.querySelector('.drag-move-ghost')?.textContent).toBe('dragMove.modeCopy');
      expect(container.querySelector('.drag-move-ghost')?.classList.contains('active')).toBe(
        os !== 'macos',
      );
      fireEvent.drop(crumb, { dataTransfer });
      expect(props.onDropFiles).toHaveBeenCalledTimes(1);
      expect(props.onDropFiles).toHaveBeenCalledWith(expect.any(Array), 'C:\\parent');
      expect(crumb.classList.contains('drag-target')).toBe(false);
      expect(props.onCrumbClick).not.toHaveBeenCalled();
    },
  );

  test.each(['macos', 'windows', 'linux'] as const)(
    'native %s drop uses the hovered address segment',
    async (os) => {
      vi.spyOn(platform, 'hostPlatform').mockReturnValue(os);
      const { container, props } = renderPane({
        crumbs: [{ label: 'parent', path: 'C:\\parent' }],
      });
      const crumb = requireHtml(container.querySelector('[data-drop-path]'));
      const hit = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
      Object.defineProperty(document, 'elementFromPoint', {
        configurable: true,
        value: vi.fn(() => crumb),
      });
      const listener = vi.mocked(window.api.fsLocal.onOsDragDrop).mock.calls.at(-1)![0];
      try {
        await act(async () => {
          await listener({ type: 'over', paths: null, point: { x: 40, y: 40 } });
        });
        expect(crumb.classList.contains('drag-target')).toBe(true);
        expect(container.querySelector('.drag-move-ghost')?.classList.contains('active')).toBe(
          os !== 'macos',
        );
        await act(async () => {
          await listener({ type: 'drop', paths: ['C:\\drop\\hello.txt'], point: { x: 40, y: 40 } });
        });
        expect(props.onDropFiles).toHaveBeenCalledTimes(1);
        expect(props.onDropFiles).toHaveBeenCalledWith(expect.any(Array), 'C:\\parent');
        expect(crumb.classList.contains('drag-target')).toBe(false);
      } finally {
        if (hit) Object.defineProperty(document, 'elementFromPoint', hit);
        else Reflect.deleteProperty(document, 'elementFromPoint');
      }
    },
  );

  test('an Explorer drag over a column header keeps the drag classes on <body>, without the wash', async () => {
    const { container } = renderPane();
    const pane = requireHtml(container.querySelector('.pane'));
    vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 400));
    const hit = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
    // With `drag-move-active` on, a header does not answer the hit test.
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: vi.fn(() => document.body),
    });
    const listener = vi.mocked(window.api.fsLocal.onOsDragDrop).mock.calls.at(-1)![0];
    const toggles = vi.spyOn(document.body.classList, 'remove');
    try {
      for (let i = 0; i < 3; i++)
        await act(async () => {
          await listener({ type: 'over', paths: null, point: { x: 40, y: 10 } });
        });
      expect(document.body.classList.contains('drag-move-active')).toBe(true);
      expect(toggles).not.toHaveBeenCalled();
      // Nothing drops there, so the list does not light up as if it would.
      expect(container.querySelector('.pane-list.drag-wash')).toBeNull();
    } finally {
      if (hit) Object.defineProperty(document, 'elementFromPoint', hit);
      else Reflect.deleteProperty(document, 'elementFromPoint');
      document.body.className = '';
    }
  });

  test('leaves both panes unfocused until user interaction', async () => {
    const user = userEvent.setup({ delay: null });
    const left = renderPane({ side: 'a', onActivate: vi.fn() });
    const right = renderPane({ side: 'b', onActivate: vi.fn() });
    const leftPane = requireHtml(left.container.querySelector('.pane'));
    const rightPane = requireHtml(right.container.querySelector('.pane'));

    expect(document.activeElement).toBe(document.body);
    expect(left.props.onActivate).not.toHaveBeenCalled();
    expect(right.props.onActivate).not.toHaveBeenCalled();

    await user.click(leftPane);
    expect(document.activeElement).toBe(leftPane);
    expect(left.props.onActivate).toHaveBeenCalledOnce();

    await user.click(rightPane);
    expect(document.activeElement).toBe(rightPane);
    expect(right.props.onActivate).toHaveBeenCalledOnce();

    leftPane.focus();
    expect(document.activeElement).toBe(leftPane);
    expect(left.props.onActivate).toHaveBeenCalledTimes(2);
  });

  test('selects, sorts, filters and supports keyboard actions', async () => {
    const user = userEvent.setup({ delay: null });
    const { container, props } = renderPane({ selectedNames: new Set(['beta.txt']) });
    const list = screen.getByRole('listbox');
    expect(
      within(list)
        .getAllByRole('option')
        .map((row) => row.dataset.name),
    ).toEqual(['Alpha', 'beta.txt', 'Zoo.txt']);
    await user.click(within(list).getByRole('option', { name: /Zoo\.txt/ }));
    expect(props.onSelectionChange).toHaveBeenCalledWith(new Set(['Zoo.txt']));

    await user.click(screen.getByRole('button', { name: 'filePane.columnSize' }));
    expect(
      within(list)
        .getAllByRole('option')
        .map((row) => row.dataset.name),
    ).toEqual(['Alpha', 'beta.txt', 'Zoo.txt']);
    await user.click(screen.getByRole('button', { name: 'filePane.columnSize' }));
    expect(
      within(list)
        .getAllByRole('option')
        .map((row) => row.dataset.name),
    ).toEqual(['Alpha', 'Zoo.txt', 'beta.txt']);

    const searchToggle = requireHtml(container.querySelector('.pane-search-toggle'));
    await user.click(searchToggle);
    const search = screen.getByPlaceholderText('filePane.searchPlaceholder');
    await user.type(search, 'zoo');
    expect(within(list).getAllByRole('option')).toHaveLength(1);
    expect(within(list).getByRole('option').dataset.name).toBe('Zoo.txt');

    await user.clear(search);
    const pane = requireHtml(container.querySelector('.pane'));
    pane.focus();
    fireEvent.keyDown(pane, { key: 'Delete', code: 'Delete', shiftKey: true });
    expect(props.onDeleteSelected).toHaveBeenCalledWith({ permanent: true });
    fireEvent.keyDown(pane, { key: 'F2', code: 'F2' });
    const rename = requireHtml(container.querySelector('.rename-input')) as HTMLInputElement;
    expect([rename.selectionStart, rename.selectionEnd]).toEqual([0, 'beta'.length]);
    await user.clear(rename);
    await user.type(rename, 'renamed.txt{Enter}');
    expect(props.onRename).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'beta.txt' }),
      'renamed.txt',
    );
  });

  test('leaves native scrollbar thumb drags to the browser', () => {
    renderPane();
    const list = screen.getByRole('listbox');
    const capture = vi.fn();
    Object.defineProperties(list, {
      offsetWidth: { configurable: true, value: 200 },
      clientWidth: { configurable: true, value: 190 },
      offsetHeight: { configurable: true, value: 160 },
      clientHeight: { configurable: true, value: 150 },
      setPointerCapture: { configurable: true, value: capture },
      getBoundingClientRect: {
        configurable: true,
        value: () => ({
          left: 20,
          top: 30,
          right: 220,
          bottom: 190,
          width: 200,
          height: 160,
          x: 20,
          y: 30,
          toJSON: () => ({}),
        }),
      },
    });

    fireEvent.pointerDown(list, { button: 0, pointerId: 1, clientX: 215, clientY: 80 });
    fireEvent.pointerDown(list, { button: 0, pointerId: 2, clientX: 100, clientY: 185 });

    expect(capture).not.toHaveBeenCalled();
  });

  test('focus returns to the pane after a rename commits, so arrow keys keep working', async () => {
    const user = userEvent.setup({ delay: null });
    const { container } = renderPane({ selectedNames: new Set(['beta.txt']) });
    const pane = requireHtml(container.querySelector('.pane'));
    pane.focus();

    fireEvent.keyDown(pane, { key: 'F2', code: 'F2' });
    const input = requireHtml(container.querySelector('.rename-input'));
    await user.type(input, '{Enter}');

    expect(document.activeElement).toBe(pane);
  });

  test('Backspace navigates the pane up one directory level', () => {
    const { container, props } = renderPane({ onNavigateUp: vi.fn() });
    const pane = requireHtml(container.querySelector('.pane'));
    pane.focus();

    fireEvent.keyDown(pane, { key: 'Backspace', code: 'Backspace' });

    expect(props.onNavigateUp).toHaveBeenCalledTimes(1);
  });

  test('Alt+Left/Right and Alt+Home navigate pane history and home', () => {
    const { container, props } = renderPane({
      onNavigateBack: vi.fn(),
      onNavigateForward: vi.fn(),
      onNavigateHome: vi.fn(),
    });
    const pane = requireHtml(container.querySelector('.pane'));
    pane.focus();

    fireEvent.keyDown(pane, { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true });
    expect(props.onNavigateBack).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(pane, { key: 'ArrowRight', code: 'ArrowRight', altKey: true });
    expect(props.onNavigateForward).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(pane, { key: 'Home', code: 'Home', altKey: true });
    expect(props.onNavigateHome).toHaveBeenCalledTimes(1);
  });

  test('an empty folder still spans its columns, so it scrolls sideways', () => {
    const { container } = renderPane({ entries: [] });
    const spacer = requireHtml(container.querySelector('.pane-list-width'));
    expect(spacer.style.gridTemplateColumns).not.toBe('');
  });

  test('a pane with no session does not span the columns, so it does not scroll sideways', () => {
    const { container } = renderPane({ entries: [], disconnected: true });
    expect(container.querySelector('.pane-list-width')).toBeNull();
  });

  test('Alt+Left still goes back with focus on a path bar button', () => {
    const { container, props } = renderPane({ onNavigateBack: vi.fn() });
    const crumb = requireHtml(container.querySelector('.pane button'));
    crumb.focus();
    fireEvent.keyDown(crumb, { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true });
    expect(props.onNavigateBack).toHaveBeenCalledTimes(1);
  });

  test('F7/Shift+F7 create a new folder/file and F8 copies the selection to the other pane', () => {
    const { container, props } = renderPane({
      selectedNames: new Set(['beta.txt']),
      onNewFolder: vi.fn(),
      onNewFile: vi.fn(),
      onCopyToOtherPane: vi.fn(),
    });
    const pane = requireHtml(container.querySelector('.pane'));
    pane.focus();

    fireEvent.keyDown(pane, { key: 'F7', code: 'F7' });
    expect(props.onNewFolder).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(pane, { key: 'F7', code: 'F7', shiftKey: true });
    expect(props.onNewFile).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(pane, { key: 'F8', code: 'F8' });
    expect(props.onCopyToOtherPane).toHaveBeenCalledTimes(1);
  });

  test('Ctrl+C/Ctrl+X mark the selection for the clipboard and Ctrl+V pastes it', () => {
    const { container, props } = renderPane({
      selectedNames: new Set(['beta.txt']),
      onCopySelection: vi.fn(),
      onCutSelection: vi.fn(),
      onPaste: vi.fn(),
    });
    const pane = requireHtml(container.querySelector('.pane'));
    pane.focus();

    fireEvent.keyDown(pane, { key: 'c', code: 'KeyC', ctrlKey: true });
    expect(props.onCopySelection).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(pane, { key: 'x', code: 'KeyX', ctrlKey: true });
    expect(props.onCutSelection).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(pane, { key: 'v', code: 'KeyV', ctrlKey: true });
    expect(props.onPaste).toHaveBeenCalledTimes(1);
  });

  test('Ctrl+C/X/V and Ctrl+A still work under a non-Latin keyboard layout', () => {
    const { container, props } = renderPane({
      selectedNames: new Set(['beta.txt']),
      onCopySelection: vi.fn(),
      onCutSelection: vi.fn(),
      onPaste: vi.fn(),
    });
    const pane = requireHtml(container.querySelector('.pane'));
    pane.focus();

    fireEvent.keyDown(pane, { key: 'ψ', code: 'KeyC', ctrlKey: true });
    expect(props.onCopySelection).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(pane, { key: 'χ', code: 'KeyX', ctrlKey: true });
    expect(props.onCutSelection).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(pane, { key: 'ω', code: 'KeyV', ctrlKey: true });
    expect(props.onPaste).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(pane, { key: 'α', code: 'KeyA', ctrlKey: true });
    expect(props.onSelectionChange).toHaveBeenCalledWith(new Set(['Zoo.txt', 'Alpha', 'beta.txt']));
  });

  test('a keyboardShortcuts override remaps rename to its new binding and disables the old default', () => {
    const { container } = renderPane({
      selectedNames: new Set(['beta.txt']),
      keyboardShortcuts: { rename: 'Ctrl+KeyR' },
    });
    const pane = requireHtml(container.querySelector('.pane'));
    pane.focus();

    fireEvent.keyDown(pane, { key: 'F2', code: 'F2' });
    expect(container.querySelector('.rename-input')).toBeNull();
    expect(container.querySelector('.name.is-renaming')).toBeNull();

    fireEvent.keyDown(pane, { key: 'r', code: 'KeyR', ctrlKey: true });
    expect(container.querySelector('.rename-input')).not.toBeNull();
  });

  test('PageDown and PageUp move the cursor a page at a time', () => {
    const { container, props } = renderPane({ selectedNames: new Set() });
    const pane = requireHtml(container.querySelector('.pane'));
    pane.focus();

    fireEvent.keyDown(pane, { key: 'PageDown' });
    expect(props.onSelectionChange).toHaveBeenLastCalledWith(new Set(['Zoo.txt']));
    fireEvent.keyDown(pane, { key: 'PageUp', shiftKey: true });
    expect(props.onSelectionChange).toHaveBeenLastCalledWith(
      new Set(['Alpha', 'beta.txt', 'Zoo.txt']),
    );
  });

  test('the folder listed again keeps the keyboard cursor; another folder starts from the top', () => {
    const { container, props, rerender } = renderPane({ selectedNames: new Set() });
    const pane = requireHtml(container.querySelector('.pane'));
    pane.focus();
    fireEvent.keyDown(pane, { key: 'ArrowDown' });
    fireEvent.keyDown(pane, { key: 'ArrowDown' });
    expect(props.onSelectionChange).toHaveBeenLastCalledWith(new Set(['beta.txt']));

    // F5, or a transfer finishing in this folder: a new list, one name more.
    const listedAgain = [...entries, { name: 'new.txt', isDirectory: false, size: 1 }];
    rerender(<FilePane {...props} entries={listedAgain} selectedNames={new Set(['beta.txt'])} />);
    fireEvent.keyDown(pane, { key: 'ArrowDown', shiftKey: true });
    expect(props.onSelectionChange).toHaveBeenLastCalledWith(new Set(['beta.txt', 'new.txt']));

    rerender(
      <FilePane
        {...props}
        crumbs={[{ label: 'other', path: '/other' }]}
        entries={listedAgain}
        selectedNames={new Set()}
      />,
    );
    fireEvent.keyDown(pane, { key: 'ArrowDown' });
    expect(props.onSelectionChange).toHaveBeenLastCalledWith(new Set(['Alpha']));
  });

  test('typing letters jumps to the first matching name, and a repeated letter cycles', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const { container, props } = renderPane({
      entries: [
        { name: 'beta.txt', isDirectory: false, size: 1 },
        { name: 'Alpha', isDirectory: true, size: 0 },
        { name: 'avocado.txt', isDirectory: false, size: 1 },
        { name: 'Bear.txt', isDirectory: false, size: 1 },
        { name: 'apple.txt', isDirectory: false, size: 1 },
      ],
    });
    const pane = requireHtml(container.querySelector('.pane'));
    pane.focus();
    const type = (key: string) => fireEvent.keyDown(pane, { key });
    const selected = () => vi.mocked(props.onSelectionChange).mock.lastCall?.[0];

    // Letters typed in quick succession build one prefix, case-insensitively.
    type('b');
    expect(selected()).toEqual(new Set(['Bear.txt']));
    type('e');
    type('t');
    expect(selected()).toEqual(new Set(['beta.txt']));

    // A pause longer than the typing window starts a new prefix.
    now.mockReturnValue(11_000);
    type('a');
    expect(selected()).toEqual(new Set(['Alpha']));

    // The same letter again moves on to the next name with it, then wraps.
    type('a');
    expect(selected()).toEqual(new Set(['apple.txt']));
    type('a');
    expect(selected()).toEqual(new Set(['avocado.txt']));
    type('a');
    expect(selected()).toEqual(new Set(['Alpha']));

    // A letter no name starts with leaves the selection where it was.
    now.mockReturnValue(13_000);
    const calls = vi.mocked(props.onSelectionChange).mock.calls.length;
    type('q');
    expect(vi.mocked(props.onSelectionChange).mock.calls.length).toBe(calls);
    now.mockRestore();
  });

  test('a right-click with Shift asks the menu for permanent deletion', () => {
    const getContextMenuItems = vi.fn(() => [{ label: 'x', onClick: vi.fn() }]);
    renderPane({ getContextMenuItems });
    const row = screen.getByText('beta.txt');
    fireEvent.contextMenu(row);
    expect(getContextMenuItems).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'beta.txt' }),
      expect.objectContaining({ permanent: false }),
    );
    fireEvent.contextMenu(row, { shiftKey: true });
    expect(getContextMenuItems).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'beta.txt' }),
      expect.objectContaining({ permanent: true }),
    );
  });

  test('Space toggles the active row in/out of the selection without moving the cursor', () => {
    const { container, props } = renderPane({ selectedNames: new Set() });
    const pane = requireHtml(container.querySelector('.pane'));
    pane.focus();

    // No row is active yet (nothing clicked/arrowed to) — Space falls back
    // to the first row, same as ArrowDown's own no-active-row fallback.
    fireEvent.keyDown(pane, { key: ' ' });
    expect(props.onSelectionChange).toHaveBeenCalledWith(new Set(['Alpha']));

    const { container: container2, props: props2 } = renderPane({
      selectedNames: new Set(['Alpha']),
    });
    const pane2 = requireHtml(container2.querySelector('.pane'));
    pane2.focus();

    fireEvent.keyDown(pane2, { key: ' ' });
    expect(props2.onSelectionChange).toHaveBeenCalledWith(new Set());
  });

  test('forwards an operating-system file drop through the pane boundary', () => {
    const { props } = renderPane();
    const list = screen.getByRole('listbox');
    const files = [new File(['payload'], 'upload.txt')];
    fireEvent.drop(list, { dataTransfer: { files, items: [], types: ['Files'] } });
    expect(props.onDropFiles).toHaveBeenCalledWith(
      [{ name: 'upload.txt', path: 'C:\\drop\\upload.txt', isDirectory: false }],
      null,
    );
  });

  test('Ctrl+A selects every file even while a descendant control (not .pane itself) has focus', () => {
    const { props } = renderPane();
    const columnHeader = screen.getByRole('button', { name: 'filePane.columnSize' });
    columnHeader.focus();
    expect(document.activeElement).toBe(columnHeader);

    fireEvent.keyDown(columnHeader, { key: 'a', code: 'KeyA', ctrlKey: true });

    expect(props.onSelectionChange).toHaveBeenCalledWith(new Set(['Zoo.txt', 'Alpha', 'beta.txt']));
  });

  test('a pane that cannot take an OS drop says so instead of swallowing it', () => {
    const { container } = renderPane({ onDropFiles: undefined });
    const list = requireHtml(container.querySelector('.pane-list'));
    const dataTransfer = { dropEffect: 'copy', files: [], items: [] };

    fireEvent.dragOver(list, { dataTransfer });
    expect(list.classList.contains('drag-wash-invalid')).toBe(true);
    expect(list.classList.contains('drag-wash')).toBe(false);
    expect(dataTransfer.dropEffect).toBe('none');
    // Blurring the list is CSS's half of the answer; the reason is this one.
    expect(container.querySelector('.pane-drop-refusal')?.textContent).toBe(
      'filePane.connectFirst',
    );
  });

  test('a pane that can take an OS drop keeps the accepting wash', () => {
    const { container } = renderPane();
    const list = requireHtml(container.querySelector('.pane-list'));
    const dataTransfer = { dropEffect: 'none', files: [], items: [] };

    fireEvent.dragOver(list, { dataTransfer });
    expect(list.classList.contains('drag-wash')).toBe(true);
    expect(list.classList.contains('drag-wash-invalid')).toBe(false);
    expect(dataTransfer.dropEffect).toBe('copy');
  });

  test('starts a pane-to-pane drag with the current multi-selection', () => {
    const { props } = renderPane({ selectedNames: new Set(['Zoo.txt', 'beta.txt']) });
    const row = within(screen.getByRole('listbox')).getByRole('option', { name: /Zoo\.txt/ });

    fireEvent.mouseDown(row, { button: 0, clientX: 25, clientY: 40 });

    expect(props.dragMoveStart).toHaveBeenCalledTimes(1);
    expect(props.dragMoveStart).toHaveBeenCalledWith(
      'a',
      expect.arrayContaining(['Zoo.txt', 'beta.txt']),
      expect.objectContaining({ name: 'Zoo.txt', isDirectory: false }),
      expect.objectContaining({ button: 0 }),
    );
  });

  test('right-click selects an unselected row before opening its context menu', () => {
    const { props } = renderPane({ selectedNames: new Set(['beta.txt']) });
    const row = within(screen.getByRole('listbox')).getByRole('option', { name: /Zoo\.txt/ });

    fireEvent.contextMenu(row);

    expect(props.onSelectionChange).toHaveBeenCalledWith(new Set(['Zoo.txt']));
  });

  test('right-click on a row already part of a multi-selection leaves the selection untouched', () => {
    const { props } = renderPane({ selectedNames: new Set(['Zoo.txt', 'beta.txt']) });
    const row = within(screen.getByRole('listbox')).getByRole('option', { name: /Zoo\.txt/ });

    fireEvent.contextMenu(row);

    expect(props.onSelectionChange).not.toHaveBeenCalled();
  });

  test('the context menu of a row is handed a rename that starts renaming it in place', () => {
    const getContextMenuItems: NonNullable<FilePaneProps['getContextMenuItems']> = vi.fn(() => [
      { label: 'item', onClick: () => {} },
    ]);
    const { container } = renderPane({ getContextMenuItems });
    const row = within(screen.getByRole('listbox')).getByRole('option', { name: /Zoo\.txt/ });

    fireEvent.contextMenu(row);

    const [entry, options] = vi.mocked(getContextMenuItems).mock.calls[0]!;
    expect(entry?.name).toBe('Zoo.txt');
    expect(container.querySelector('.rename-input')).toBeNull();
    act(() => void options.rename!());
    expect(container.querySelector('.rename-input')).not.toBeNull();
  });

  describe('row interactions stay correct across a re-render the row itself skips', () => {
    test('Ctrl+click toggles against the current selection, not the one from before the last re-render', () => {
      const { props, rerender } = renderPane({ selectedNames: new Set(['beta.txt']) });
      // 'Zoo.txt' is unselected in both this render and the next — its own
      // `selected` prop never changes, so FileRow is free to memo-bail on it.
      rerender(<FilePane {...props} selectedNames={new Set(['Alpha'])} />);

      const row = within(screen.getByRole('listbox')).getByRole('option', { name: /Zoo\.txt/ });
      fireEvent.click(row, { ctrlKey: true });

      // A stale closure would toggle against the render-1 selection
      // (Set(['beta.txt'])) and report Set(['beta.txt', 'Zoo.txt']) instead.
      expect(props.onSelectionChange).toHaveBeenCalledWith(new Set(['Alpha', 'Zoo.txt']));
    });

    test('starting a drag picks up the current multi-selection, not the one from before the last re-render', () => {
      const { props, rerender } = renderPane({
        selectedNames: new Set(['Zoo.txt', 'beta.txt']),
      });
      // 'Zoo.txt' stays selected across both renders — its `selected` prop
      // never changes even though the rest of the selection does.
      rerender(<FilePane {...props} selectedNames={new Set(['Zoo.txt', 'Alpha'])} />);

      const row = within(screen.getByRole('listbox')).getByRole('option', { name: /Zoo\.txt/ });
      fireEvent.mouseDown(row, { button: 0, clientX: 25, clientY: 40 });

      // A stale closure would drag the render-1 selection (['Zoo.txt',
      // 'beta.txt']) instead of the current one.
      expect(props.dragMoveStart).toHaveBeenCalledWith(
        'a',
        expect.arrayContaining(['Zoo.txt', 'Alpha']),
        expect.objectContaining({ name: 'Zoo.txt' }),
        expect.anything(),
      );
    });
  });

  test('a row whose own props are unchanged skips re-rendering across an unrelated pane re-render', () => {
    const iconSpy = vi.spyOn(fileListModel, 'fileIconName');
    const { props, rerender } = renderPane({ selectedNames: new Set(['beta.txt']) });
    iconSpy.mockClear();

    rerender(<FilePane {...props} getContextMenuItems={() => []} />);

    expect(iconSpy).not.toHaveBeenCalled();
    iconSpy.mockRestore();
  });
  test('on macOS Ctrl+click opens row context menu without triggering normal click selection', () => {
    const userAgentSpy = vi
      .spyOn(navigator, 'userAgent', 'get')
      .mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
    const getContextMenuItems = vi.fn(() => [{ label: 'item', onClick: () => {} }]);
    const { props } = renderPane({
      getContextMenuItems,
      selectedNames: new Set(['Zoo.txt', 'beta.txt']),
    });
    const row = within(screen.getByRole('listbox')).getByRole('option', { name: /Zoo\.txt/ });

    // On macOS, Ctrl+click acts as a secondary click: opens context menu and leaves multi-selection intact
    fireEvent.click(row, { ctrlKey: true, button: 0 });

    expect(getContextMenuItems).toHaveBeenCalled();
    expect(props.onSelectionChange).not.toHaveBeenCalled();
    userAgentSpy.mockRestore();
  });

  test('exiting inline rename with Escape prevents default, focuses the pane without scrolling, and restores list scroll', () => {
    const { container } = renderPane({ selectedNames: new Set(['Alpha']) });
    const pane = requireHtml(container.querySelector('.pane'));
    const list = screen.getByRole('listbox');
    list.scrollTop = 42;
    list.scrollLeft = 7;

    pane.focus();
    fireEvent.keyDown(pane, { key: 'F2', code: 'F2' });
    const rename = requireHtml(container.querySelector('.rename-input'));
    expect(rename.parentElement?.classList.contains('is-renaming')).toBe(true);

    const focusSpy = vi.spyOn(pane, 'focus').mockImplementation(() => {
      // Simulate WebKit scrolling the list when focus moves back to the pane.
      list.scrollTop = 999;
    });

    const escapeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    fireEvent(rename, escapeEvent);

    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(container.querySelector('.rename-input')).toBeNull();
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(list.scrollTop).toBe(42);
    expect(list.scrollLeft).toBe(7);
    focusSpy.mockRestore();
  });

  test('shows loadFailed for listing failures and keeps emptyFolder for non-listing errors', () => {
    const first = renderPane({
      entries: [],
      errorMessage: 'Permission denied',
      loadFailed: true,
      onDismissError: vi.fn(),
    });
    expect(screen.getByText('filePane.loadFailed')).toBeTruthy();
    expect(screen.queryByText('filePane.emptyFolder')).toBeNull();
    first.unmount();

    renderPane({
      entries: [],
      errorMessage: 'Cannot create folder',
      loadFailed: false,
      onDismissError: vi.fn(),
    });
    expect(screen.getByText('filePane.emptyFolder')).toBeTruthy();
    expect(screen.queryByText('filePane.loadFailed')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('Cannot create folder');
  });

  test('empty search results offer a Clear search button that restores the file list', async () => {
    const user = userEvent.setup({ delay: null });
    const { container } = renderPane();
    const pane = requireHtml(container.querySelector('.pane'));

    await user.click(requireHtml(container.querySelector('.pane-search-toggle')));
    await user.type(screen.getByPlaceholderText('filePane.searchPlaceholder'), 'nonexistent');
    expect(screen.getByText('filePane.nothingFound')).toBeTruthy();

    await user.click(
      within(requireHtml(container.querySelector('.pane-empty'))).getByRole('button', {
        name: 'siteManagerDialog.clearSearch',
      }),
    );
    expect(screen.queryByText('filePane.nothingFound')).toBeNull();
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(3);
    expect(document.activeElement).toBe(pane);
  });

  test('F2 rename does not commit on blur when the window loses focus (Alt+Tab)', () => {
    const onRename = vi.fn();
    const { container } = renderPane({ selectedNames: new Set(['Alpha']), onRename });
    const pane = requireHtml(container.querySelector('.pane'));
    pane.focus();
    fireEvent.keyDown(pane, { key: 'F2', code: 'F2' });
    const rename = requireHtml(container.querySelector('.rename-input')) as HTMLInputElement;
    fireEvent.change(rename, { target: { value: 'Alpha-edited' } });

    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    try {
      fireEvent.blur(rename);
    } finally {
      hasFocusSpy.mockRestore();
    }

    expect(onRename).not.toHaveBeenCalled();
    expect(container.querySelector('.rename-input')).not.toBeNull();
  });

  test('renders pane summary for local and remote folders and hides it when empty or disconnected', () => {
    const local = renderPane({ kind: 'local' });
    expect(local.container.querySelector('.pane-summary')?.textContent).toBe(
      'filePane.summaryWithSize',
    );
    local.unmount();

    const remote = renderPane({ kind: 'remote', side: 'b', disconnected: false });
    expect(remote.container.querySelector('.pane-summary')?.textContent).toBe(
      'filePane.summaryWithSize',
    );
    remote.unmount();

    const selected = renderPane({ selectedNames: new Set(['Zoo.txt']) });
    expect(selected.container.querySelector('.pane-summary')?.textContent).toBe(
      'filePane.summarySelectedWithSize',
    );
    selected.unmount();

    const filtered = renderPane({ filterText: 'beta', onFilterTextChange: vi.fn() });
    expect(filtered.container.querySelector('.pane-summary')?.textContent).toBe(
      'filePane.summaryFiltered',
    );
    filtered.unmount();

    const empty = renderPane({ entries: [] });
    expect(empty.container.querySelector('.pane-summary')).toBeNull();
    empty.unmount();

    const disconnected = renderPane({ kind: 'remote', disconnected: true });
    expect(disconnected.container.querySelector('.pane-summary')).toBeNull();
    disconnected.unmount();

    const withError = renderPane({
      kind: 'local',
      errorMessage: 'Permission denied',
      onDismissError: vi.fn(),
    });
    expect(withError.container.querySelector('.pane-error-bar')).not.toBeNull();
    expect(withError.container.querySelector('.pane-summary')).toBeNull();
  });

  test('column header context menu toggles Folders always on top and updates row order live', () => {
    const entries = [
      { name: 'z-folder', isDirectory: true },
      { name: 'a-file.txt', isDirectory: false, size: 10 },
    ];
    const onFoldersFirstChange = vi.fn();
    const view = renderPane({ entries, foldersFirst: true, onFoldersFirstChange });
    const rowNames = () =>
      Array.from(view.container.querySelectorAll('.pane-list .row .name')).map(
        (el) => el.textContent,
      );
    expect(rowNames()).toEqual(['z-folder', 'a-file.txt']);

    const header = view.container.querySelector('.col-header');
    expect(header).not.toBeNull();
    fireEvent.contextMenu(header!);
    const toggle = () => screen.getByRole('menuitemcheckbox', { name: 'settings.foldersFirst' });
    expect(toggle().getAttribute('aria-checked')).toBe('true');

    fireEvent.click(toggle());
    expect(onFoldersFirstChange).toHaveBeenCalledWith(false);
    // keepOpen keeps the column header context menu open for multiple toggles.
    expect(toggle()).toBeTruthy();

    // Updating the prop without unmounting re-sorts live and reflects the new checked state.
    view.rerender(<FilePane {...view.props} foldersFirst={false} />);
    expect(rowNames()).toEqual(['a-file.txt', 'z-folder']);
    expect(toggle().getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle());
    expect(onFoldersFirstChange).toHaveBeenLastCalledWith(true);
  });

  test('displays live, finished, approximate, and failed folder sizes in the Size column and sorts by finished size', () => {
    const folderEntries: FileEntry[] = [
      { name: 'Small', isDirectory: true },
      { name: 'Large', isDirectory: true },
      { name: 'Counting', isDirectory: true },
      { name: 'Broken', isDirectory: true },
      { name: 'note.txt', isDirectory: false, size: 1024 },
    ];
    const folderSizes = new Map<string, fileListModel.FolderSizeEntry>([
      [
        'Small',
        {
          status: 'done',
          stats: {
            folders: 0,
            files: 2,
            totalBytes: 512,
            skippedLinks: 1,
            skippedUnreadable: 0,
            truncated: false,
          },
        },
      ],
      [
        'Large',
        {
          status: 'done',
          stats: {
            folders: 3,
            files: 10,
            totalBytes: 4096,
            skippedLinks: 0,
            skippedUnreadable: 0,
            truncated: false,
          },
        },
      ],
      ['Counting', { status: 'counting', bytes: 2048, hasProgress: true }],
      ['Broken', { status: 'error', message: 'Access denied' }],
    ]);

    const view = renderPane({ entries: folderEntries, folderSizes, foldersFirst: true });
    const sizeCell = (name: string) =>
      view.container.querySelector(
        `.pane-list .row[data-name="${name}"] [data-column-cell="size"]`,
      )!;

    expect(sizeCell('Large').textContent).toBe('4.0 KB');
    expect(sizeCell('Large').getAttribute('data-tooltip')).toContain('filePane.summaryWithSize');
    expect(sizeCell('Small').textContent).toBe('~512 B');
    expect(sizeCell('Small').classList.contains('is-approx')).toBe(true);
    expect(sizeCell('Small').getAttribute('data-tooltip')).toContain(
      'folderProperties.skippedLinks',
    );
    expect(sizeCell('Counting').classList.contains('is-counting')).toBe(true);
    expect(sizeCell('Counting').querySelector('.folder-size-spinner')).not.toBeNull();
    expect(sizeCell('Counting').textContent).toBe('2.0 KB');
    expect(sizeCell('Counting').getAttribute('data-tooltip')).toBe('folderProperties.counting');
    expect(sizeCell('Broken').classList.contains('is-error')).toBe(true);
    expect(sizeCell('Broken').textContent).toBe('—');
    expect(sizeCell('Broken').getAttribute('data-tooltip')).toBe('Access denied');

    // Click Size header twice for descending order: Large (4 KB), Small (512 B), then Broken & Counting (-1).
    const sizeHeader = view.container.querySelector(
      '.row-header .col-header[data-column-key="size"]',
    )!;
    fireEvent.click(sizeHeader);
    fireEvent.click(sizeHeader);
    const rowNames = () =>
      Array.from(view.container.querySelectorAll('.pane-list .row')).map((el) =>
        el.getAttribute('data-name'),
      );
    expect(rowNames()).toEqual(['Large', 'Small', 'Broken', 'Counting', 'note.txt']);

    // Live progress ticks on Counting must not re-order rows while counting.
    const nextSizes = new Map(folderSizes);
    nextSizes.set('Counting', { status: 'counting', bytes: 99_999, hasProgress: true });
    view.rerender(<FilePane {...view.props} folderSizes={nextSizes} />);
    expect(sizeCell('Counting').textContent).toBe('98 KB');
    expect(rowNames()).toEqual(['Large', 'Small', 'Broken', 'Counting', 'note.txt']);

    // Settling Counting to done re-orders it cleanly into its sorted size position.
    const doneSizes = new Map(nextSizes);
    doneSizes.set('Counting', {
      status: 'done',
      stats: {
        folders: 1,
        files: 2,
        totalBytes: 99_999,
        skippedLinks: 0,
        skippedUnreadable: 0,
        truncated: false,
      },
    });
    view.rerender(<FilePane {...view.props} folderSizes={doneSizes} />);
    expect(rowNames()).toEqual(['Counting', 'Large', 'Small', 'Broken', 'note.txt']);
  });
});
