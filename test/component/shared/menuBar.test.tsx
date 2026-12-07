import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import MenuBar from '../../../src/components/MenuBar.tsx';
import type { MenuBarEntry } from '../../../src/components/MenuBar.tsx';

afterEach(() => {
  document.documentElement.dir = '';
  document.documentElement.removeAttribute('data-keyboard-navigation');
  vi.restoreAllMocks();
});

function sampleMenus(onAction = vi.fn()): MenuBarEntry[] {
  return [
    {
      id: 'file',
      label: 'File',
      items: [
        { id: 'new-tab', label: 'New tab', onClick: () => onAction('new-tab') },
        {
          id: 'recent',
          label: 'Recent',
          submenu: [
            { id: 'recent-1', label: 'Server A', onClick: () => onAction('recent-1') },
            { id: 'recent-2', label: 'Server B', onClick: () => onAction('recent-2') },
          ],
        },
        { id: 'quit', label: 'Quit', onClick: () => onAction('quit') },
      ],
    },
    {
      id: 'edit',
      label: 'Edit',
      items: [
        { id: 'settings', label: 'Settings', onClick: () => onAction('settings') },
        { id: 'reset', label: 'Reset layout', onClick: () => onAction('reset') },
      ],
    },
    {
      id: 'transfer',
      label: 'Transfer',
      items: [{ id: 'copy-right', label: 'Copy right', disabled: true }],
    },
    {
      id: 'help',
      label: 'Help',
      items: [{ id: 'about', label: 'About', onClick: () => onAction('about') }],
    },
  ];
}

test('roving tabIndex keeps one Tab stop and moves triggers with arrows, Home, End and RTL', () => {
  render(<MenuBar menus={sampleMenus()} />);
  const file = screen.getByRole('menuitem', { name: 'File' });
  const edit = screen.getByRole('menuitem', { name: 'Edit' });
  const transfer = screen.getByRole('menuitem', { name: 'Transfer' });
  const help = screen.getByRole('menuitem', { name: 'Help' });

  expect([file.tabIndex, edit.tabIndex, transfer.tabIndex, help.tabIndex]).toEqual([0, -1, -1, -1]);

  file.focus();
  fireEvent.keyDown(file, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(edit);
  expect([file.tabIndex, edit.tabIndex, transfer.tabIndex, help.tabIndex]).toEqual([-1, 0, -1, -1]);

  fireEvent.keyDown(edit, { key: 'End' });
  expect(document.activeElement).toBe(help);
  fireEvent.keyDown(help, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(file);
  fireEvent.keyDown(file, { key: 'Home' });
  expect(document.activeElement).toBe(file);

  document.documentElement.dir = 'rtl';
  fireEvent.keyDown(file, { key: 'ArrowLeft' });
  expect(document.activeElement).toBe(edit);
});

test('ArrowUp opens with last item focused, horizontal arrows switch menus (including all-disabled) and step through submenus', () => {
  render(<MenuBar menus={sampleMenus()} />);
  const file = screen.getByRole('menuitem', { name: 'File' });
  const transfer = screen.getByRole('menuitem', { name: 'Transfer' });
  file.focus();

  fireEvent.keyDown(file, { key: 'ArrowUp' });
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Quit' }));

  // ArrowRight on a leaf item switches straight to the next menubar menu.
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
  expect(screen.getByRole('menuitem', { name: 'Edit' }).getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Settings' }));

  // Switching into an all-disabled menu keeps focus on its trigger so arrows keep working.
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
  expect(transfer.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(transfer);

  // Moving past the all-disabled menu lands in Help, then Tab closes it cleanly.
  fireEvent.keyDown(transfer, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'About' }));

  // Navigate back to File to exercise submenus.
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
  const newTab = screen.getByRole('menuitem', { name: 'New tab' });
  expect(document.activeElement).toBe(newTab);

  // Open submenu with ArrowRight, close only submenu with ArrowLeft.
  fireEvent.keyDown(newTab, { key: 'ArrowDown' });
  const recent = screen.getByRole('menuitem', { name: 'Recent' });
  expect(document.activeElement).toBe(recent);
  fireEvent.keyDown(recent, { key: 'ArrowRight' });
  const serverA = screen.getByRole('menuitem', { name: 'Server A' });
  expect(document.activeElement).toBe(serverA);

  fireEvent.keyDown(serverA, { key: 'ArrowLeft' });
  expect(screen.queryByRole('menuitem', { name: 'Server A' })).toBeNull();
  expect(document.activeElement).toBe(recent);
});

test('Escape steps out of submenu -> dropdown -> trigger -> previous workspace element or focus-home fallback', () => {
  const { rerender } = render(
    <div>
      <MenuBar menus={sampleMenus()} />
      <button type="button">Pause</button>
      <div className="pane" tabIndex={0} data-focus-home="">
        Pane
      </div>
    </div>,
  );
  const pane = document.querySelector<HTMLElement>('.pane')!;
  const pause = screen.getByRole('button', { name: 'Pause' });
  const file = screen.getByRole('menuitem', { name: 'File' });
  pane.focus();

  // Move focus into menubar from pane.
  fireEvent.focus(file, { relatedTarget: pane });
  file.focus();
  fireEvent.keyDown(file, { key: 'ArrowDown' });
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
  expect(screen.getByRole('menuitem', { name: 'Server A' })).toBeTruthy();

  // 1st Escape: closes only the submenu and keeps parent item focused.
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('menuitem', { name: 'Server A' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Recent' }));

  // 2nd Escape: closes dropdown and focuses the File trigger.
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('menuitem', { name: 'Recent' })).toBeNull();
  expect(document.activeElement).toBe(file);

  // 3rd Escape: leaves menubar and returns focus to the pane.
  fireEvent.keyDown(file, { key: 'Escape' });
  expect(document.activeElement).toBe(pane);

  // If the pre-menubar element became disabled, Escape falls back to [data-focus-home].
  pause.focus();
  fireEvent.focus(file, { relatedTarget: pause });
  file.focus();
  rerender(
    <div>
      <MenuBar menus={sampleMenus()} />
      <button type="button" disabled>
        Pause
      </button>
      <div className="pane" tabIndex={0} data-focus-home="">
        Pane
      </div>
    </div>,
  );
  fireEvent.keyDown(file, { key: 'Escape' });
  expect(document.activeElement).toBe(pane);
});

test('Tab inside an open dropdown or on an all-disabled open trigger closes the menu synchronously', () => {
  render(<MenuBar menus={sampleMenus()} />);
  const file = screen.getByRole('menuitem', { name: 'File' });
  file.focus();
  fireEvent.keyDown(file, { key: 'ArrowDown' });
  const newTab = screen.getByRole('menuitem', { name: 'New tab' });
  expect(document.activeElement).toBe(newTab);

  // Ctrl+Tab should not be treated as a plain Tab exit.
  fireEvent.keyDown(newTab, { key: 'Tab', ctrlKey: true });
  expect(screen.getByRole('menuitem', { name: 'New tab' })).toBeTruthy();

  fireEvent.keyDown(newTab, { key: 'Tab' });
  expect(screen.queryByRole('menuitem', { name: 'New tab' })).toBeNull();
  expect(document.activeElement).toBe(file);

  // Same when open on an all-disabled menu where focus remains on the trigger.
  const transfer = screen.getByRole('menuitem', { name: 'Transfer' });
  transfer.focus();
  fireEvent.keyDown(transfer, { key: 'ArrowDown' });
  expect(transfer.getAttribute('aria-expanded')).toBe('true');
  fireEvent.keyDown(transfer, { key: 'Tab' });
  expect(transfer.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(transfer);
});

test('standalone Alt toggles menubar focus, ignores Alt+key chords and yields to open dialogs or popups', () => {
  const { rerender } = render(
    <div>
      <MenuBar menus={sampleMenus()} />
      <div className="pane" tabIndex={0} data-focus-home="">
        Pane
      </div>
    </div>,
  );
  const pane = document.querySelector<HTMLElement>('.pane')!;
  const file = screen.getByRole('menuitem', { name: 'File' });
  pane.focus();

  // Alt+ArrowLeft must not focus the menubar.
  fireEvent.keyDown(window, { key: 'Alt', altKey: true });
  fireEvent.keyDown(window, { key: 'ArrowLeft', altKey: true });
  fireEvent.keyUp(window, { key: 'Alt' });
  expect(document.activeElement).toBe(pane);

  // Standalone Alt focuses the menubar and enables keyboard navigation cues.
  fireEvent.keyDown(window, { key: 'Alt', altKey: true });
  fireEvent.keyUp(window, { key: 'Alt' });
  expect(document.activeElement).toBe(file);
  expect(document.documentElement.hasAttribute('data-keyboard-navigation')).toBe(true);

  // Second standalone Alt returns focus to the workspace pane.
  fireEvent.keyDown(window, { key: 'Alt', altKey: true });
  fireEvent.keyUp(window, { key: 'Alt' });
  expect(document.activeElement).toBe(pane);

  // Standalone Alt is ignored while a context menu is open.
  rerender(
    <div>
      <MenuBar menus={sampleMenus()} />
      <div className="pane" tabIndex={0} data-focus-home="">
        Pane
      </div>
      <div className="context-menu" role="menu">
        <button type="button" role="menuitem">
          Copy
        </button>
      </div>
    </div>,
  );
  const copy = screen.getByRole('menuitem', { name: 'Copy' });
  copy.focus();
  fireEvent.keyDown(window, { key: 'Alt', altKey: true });
  fireEvent.keyUp(window, { key: 'Alt' });
  expect(document.activeElement).toBe(copy);

  // Standalone Alt is ignored while a modal dialog is open.
  rerender(
    <div>
      <MenuBar menus={sampleMenus()} />
      <div className="pane" tabIndex={0} data-focus-home="">
        Pane
      </div>
      <div role="dialog" tabIndex={0}>
        Dialog
      </div>
    </div>,
  );
  const dialog = screen.getByRole('dialog');
  dialog.focus();
  fireEvent.keyDown(window, { key: 'Alt', altKey: true });
  fireEvent.keyUp(window, { key: 'Alt' });
  expect(document.activeElement).toBe(dialog);
});
