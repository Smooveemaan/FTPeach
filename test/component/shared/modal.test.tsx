import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import ConfirmDialog from '../../../src/components/ConfirmDialog.tsx';
import Modal from '../../../src/components/Modal.tsx';
import PromptDialog from '../../../src/components/PromptDialog.tsx';
import SelectMenu from '../../../src/components/SelectMenu.tsx';
import UnsavedChangesDialog from '../../../src/components/UnsavedChangesDialog.tsx';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('critical dialog accessibility', () => {
  beforeEach(() => document.body.replaceChildren());

  test('labels the dialog, traps Tab, closes with Escape and restores focus', async () => {
    const user = userEvent.setup({ delay: null });
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const onClose = vi.fn();
    const view = render(
      <Modal title="Delete file" onClose={onClose} footer={<button>Confirm</button>}>
        <button>First</button>
      </Modal>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Delete file' });
    expect(dialog).toHaveProperty('ariaModal', 'true');
    // Autofocus deliberately skips the header close (X) button so Enter reaches
    // the dialog's own content instead of dismissing it; the focus trap still
    // wraps round to that button on Tab, which the next assertion covers.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First' }));
    screen.getByText('Confirm').focus();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'common.close' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();

    view.unmount();
    expect(document.activeElement).toBe(opener);
  });

  test('Escape closes only the dialog opened last', () => {
    const lower = vi.fn();
    const upper = vi.fn();
    const tree = (showUpper: boolean) => (
      <>
        <Modal title="Lower" onClose={lower}>
          <button>Lower</button>
        </Modal>
        {showUpper && (
          <Modal title="Upper" onClose={upper}>
            <button>Upper</button>
          </Modal>
        )}
      </>
    );
    const view = render(tree(true));

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(upper).toHaveBeenCalledOnce();
    expect(lower).not.toHaveBeenCalled();

    view.rerender(tree(false));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(lower).toHaveBeenCalledOnce();
    view.unmount();
  });

  test('prompt trims input and submits from the keyboard', async () => {
    const user = userEvent.setup({ delay: null });
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    render(
      <PromptDialog
        title="Rename"
        label="Name"
        defaultValue=" old "
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    );
    const input = screen.getByRole('textbox', { name: 'Name' });
    await user.clear(input);
    await user.type(input, '  new name  {Enter}');
    expect(onSubmit).toHaveBeenCalledWith('new name');
    expect(onClose).toHaveBeenCalledOnce();
  });

  test('focus goes back to the last used pane when the opener is gone', () => {
    const pane = document.createElement('div');
    pane.tabIndex = 0;
    pane.setAttribute('data-focus-home', '');
    const menuItem = document.createElement('button');
    document.body.append(pane, menuItem);
    menuItem.focus();
    const view = render(
      <Modal title="Settings" onClose={() => {}}>
        <button>Close</button>
      </Modal>,
    );
    menuItem.remove();
    view.unmount();
    expect(document.activeElement).toBe(pane);
  });

  test('a prompt that fails validation keeps the dialog and the input', async () => {
    const user = userEvent.setup({ delay: null });
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    render(
      <PromptDialog
        title="Permissions"
        label="Mode"
        defaultValue="644"
        validate={(value) => (value === '999' ? 'Bad mode' : null)}
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    );
    const input = screen.getByRole('textbox', { name: 'Mode' });
    await user.clear(input);
    await user.type(input, '999{Enter}');
    expect(screen.getByRole('alert').textContent).toBe('Bad mode');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect((input as HTMLInputElement).value).toBe('999');
  });

  test('Tab belongs to the dialog on top, and skips hidden fields', async () => {
    const user = userEvent.setup({ delay: null });
    const tree = (showUpper: boolean) => (
      <>
        <Modal title="Lower" onClose={() => {}}>
          <button>Lower</button>
        </Modal>
        {showUpper && (
          <Modal title="Upper" onClose={() => {}}>
            <button>Upper</button>
            <input aria-label="Hidden" hidden />
            <div hidden>
              <button>Inside hidden</button>
            </div>
          </Modal>
        )}
      </>
    );
    const view = render(tree(true));
    const upper = screen.getByRole('button', { name: 'Upper' });
    expect(document.activeElement).toBe(upper);
    const reached = new Set<Element | null>();
    for (let index = 0; index < 6; index += 1) {
      await user.tab();
      reached.add(document.activeElement);
    }
    const upperDialog = screen.getByRole('dialog', { name: 'Upper' });
    for (const element of reached) expect(upperDialog.contains(element)).toBe(true);
    expect(reached.has(screen.getByText('Inside hidden'))).toBe(false);

    // Once the upper one closes, the lower one traps Tab again.
    view.rerender(tree(false));
    screen.getByRole('button', { name: 'Lower' }).focus();
    await user.tab();
    expect(screen.getByRole('dialog', { name: 'Lower' }).contains(document.activeElement)).toBe(
      true,
    );
  });

  test('the background is inert while a dialog is open, in whatever order dialogs close', () => {
    const background = document.createElement('button');
    const titleBar = document.createElement('div');
    titleBar.className = 'title-bar';
    const alreadyInert = document.createElement('div');
    alreadyInert.setAttribute('inert', '');
    document.body.append(titleBar, background, alreadyInert);
    const tree = (lower: boolean, upper: boolean) => (
      <>
        {lower && (
          <Modal title="Lower" onClose={() => {}}>
            <button>Lower</button>
          </Modal>
        )}
        {upper && (
          <Modal title="Upper" onClose={() => {}}>
            <button>Upper</button>
          </Modal>
        )}
      </>
    );
    const view = render(tree(true, true));
    expect(background.hasAttribute('inert')).toBe(true);
    expect(titleBar.hasAttribute('inert')).toBe(false);
    expect(screen.getByRole('dialog', { name: 'Lower' }).closest('[inert]')).not.toBeNull();
    expect(screen.getByRole('dialog', { name: 'Upper' }).closest('[inert]')).toBeNull();

    // The lower dialog closing first must not free what the upper one holds.
    view.rerender(tree(false, true));
    expect(background.hasAttribute('inert')).toBe(true);
    view.rerender(tree(false, false));
    expect(background.hasAttribute('inert')).toBe(false);
    expect(alreadyInert.hasAttribute('inert')).toBe(true);
  });

  test('a dialog opened later stacks above an already-open dialog even when earlier in DOM order', () => {
    const tree = (showEarlierInDom: boolean) => (
      <>
        {showEarlierInDom && (
          <Modal title="Unlock" onClose={() => {}}>
            <button>Unlock</button>
          </Modal>
        )}
        <Modal title="Import" onClose={() => {}}>
          <button>Import</button>
        </Modal>
      </>
    );
    const view = render(tree(false));
    const importOverlay = screen.getByRole('dialog', { name: 'Import' })
      .parentElement as HTMLElement;
    expect(importOverlay.style.zIndex).toBe('300');

    view.rerender(tree(true));
    const unlockOverlay = screen.getByRole('dialog', { name: 'Unlock' })
      .parentElement as HTMLElement;
    expect(Number(unlockOverlay.style.zIndex)).toBeGreaterThan(Number(importOverlay.style.zIndex));
    expect(importOverlay.hasAttribute('inert')).toBe(true);
    expect(unlockOverlay.hasAttribute('inert')).toBe(false);

    view.rerender(tree(false));
    expect(importOverlay.style.zIndex).toBe('300');
    expect(importOverlay.hasAttribute('inert')).toBe(false);
    view.unmount();
  });

  test('a dialog with nothing to focus keeps focus on itself', async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <Modal title="Busy" onClose={() => {}} closeDisabled>
        <p>Working</p>
      </Modal>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Busy' });
    expect(document.activeElement).toBe(dialog);
    await user.tab();
    expect(document.activeElement).toBe(dialog);
  });

  test('dismissOnBackdrop={false} ignores backdrop clicks while still allowing Escape', () => {
    const onClose = vi.fn();
    const view = render(
      <Modal title="Confirm" onClose={onClose} dismissOnBackdrop={false}>
        <button>OK</button>
      </Modal>,
    );
    const overlay = screen.getByRole('dialog', { name: 'Confirm' }).parentElement as HTMLElement;
    fireEvent.mouseDown(overlay);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
    view.unmount();
  });

  test('ConfirmDialog uses alertdialog, focuses Cancel for destructive prompts, confirms for safe ones, and supports hiding close', () => {
    const dangerView = render(
      <ConfirmDialog
        title="Delete bookmark"
        message="Remove bookmark?"
        confirmLabel="Delete bookmark"
        danger
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const dangerDialog = screen.getByRole('alertdialog', { name: 'Delete bookmark' });
    expect(dangerDialog).toBeTruthy();
    expect(dangerDialog.getAttribute('aria-describedby')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'common.close' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'common.cancel' }));
    dangerView.unmount();

    const safeView = render(
      <ConfirmDialog
        title="Reset layout"
        message="Restore default panels?"
        confirmLabel="Reset"
        danger={false}
        showCloseButton={false}
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole('alertdialog', { name: 'Reset layout' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'common.close' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reset' }));
    safeView.unmount();

    const confirmFirstView = render(
      <ConfirmDialog
        title="Delete folder"
        message="Remove folder?"
        confirmLabel="Delete folder"
        danger
        defaultFocus="confirm"
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const confirmBtn = screen.getByRole('button', { name: 'Delete folder' });
    expect(confirmBtn.className).toContain('btn-danger');
    expect(document.activeElement).toBe(confirmBtn);
    confirmFirstView.unmount();
  });

  test('UnsavedChangesDialog focuses Save when enabled and falls back to Cancel when save is disabled', () => {
    const enabledView = render(
      <UnsavedChangesDialog
        message="Save changes?"
        onCancel={vi.fn()}
        onDiscard={vi.fn()}
        onSave={vi.fn()}
      />,
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'common.save' }));
    enabledView.unmount();

    const disabledView = render(
      <UnsavedChangesDialog
        message="Save changes?"
        saveDisabled
        onCancel={vi.fn()}
        onDiscard={vi.fn()}
        onSave={vi.fn()}
      />,
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'common.cancel' }));
    disabledView.unmount();
  });

  test('Escape dismisses an open SelectMenu inside a Modal before closing the Modal', () => {
    const onClose = vi.fn();
    const view = render(
      <Modal title="Settings" onClose={onClose}>
        <SelectMenu
          label="Protocol"
          value="ftp"
          options={[
            { value: 'ftp', label: 'FTP' },
            { value: 'sftp', label: 'SFTP' },
          ]}
          onChange={() => {}}
          rootClassName="protocol-select"
          triggerClassName="protocol-trigger"
          dropdownClassName="protocol-dropdown"
          caretClassName="protocol-caret"
        />
      </Modal>,
    );

    const trigger = screen.getByRole('button', { name: 'Protocol' });
    fireEvent.click(trigger);
    expect(screen.getByRole('listbox')).toBeTruthy();

    fireEvent.keyDown(document.activeElement ?? document, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
    view.unmount();
  });

  test('nested modals restore focus only when the top modal closes and ignore closing an underlying modal', () => {
    const closeOuter = vi.fn();
    const closeInner = vi.fn();
    function Stacked({ showOuter, showInner }: { showOuter: boolean; showInner: boolean }) {
      return (
        <>
          <button data-focus-home="">Home</button>
          {showOuter && (
            <Modal title="Outer" onClose={closeOuter}>
              <button>Outer action</button>
            </Modal>
          )}
          {showInner && (
            <Modal title="Inner" onClose={closeInner}>
              <button>Inner action</button>
            </Modal>
          )}
        </>
      );
    }

    // 1. Closing the top modal returns focus to the element inside the parent modal.
    const view = render(<Stacked showOuter={true} showInner={false} />);
    const outerAction = screen.getByRole('button', { name: 'Outer action' });
    expect(document.activeElement).toBe(outerAction);

    view.rerender(<Stacked showOuter={true} showInner={true} />);
    const innerAction = screen.getByRole('button', { name: 'Inner action' });
    expect(document.activeElement).toBe(innerAction);

    view.rerender(<Stacked showOuter={true} showInner={false} />);
    expect(document.activeElement).toBe(outerAction);

    // 2. Closing the underlying modal while a top modal is still open leaves focus inside the top modal.
    view.rerender(<Stacked showOuter={true} showInner={true} />);
    const topAction = screen.getByRole('button', { name: 'Inner action' });
    expect(document.activeElement).toBe(topAction);

    view.rerender(<Stacked showOuter={false} showInner={true} />);
    expect(document.activeElement).toBe(topAction);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(closeInner).toHaveBeenCalledOnce();
    expect(closeOuter).not.toHaveBeenCalled();

    // Closing the last remaining modal falls back to data-focus-home.
    view.rerender(<Stacked showOuter={false} showInner={false} />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Home' }));
    view.unmount();
  });

  test('closing the top modal after a middle modal unmounted focuses the remaining top modal', () => {
    function ThreeDeep({ a, b, c }: { a: boolean; b: boolean; c: boolean }) {
      return (
        <>
          <button data-focus-home="">Home</button>
          {a && (
            <Modal title="First" onClose={() => {}}>
              <button>First action</button>
            </Modal>
          )}
          {b && (
            <Modal title="Second" onClose={() => {}}>
              <button>Second action</button>
            </Modal>
          )}
          {c && (
            <Modal title="Third" onClose={() => {}}>
              <button>Third action</button>
            </Modal>
          )}
        </>
      );
    }

    const view = render(<ThreeDeep a={true} b={false} c={false} />);
    view.rerender(<ThreeDeep a={true} b={true} c={false} />);
    view.rerender(<ThreeDeep a={true} b={true} c={true} />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Third action' }));

    // Middle modal closes first; top modal keeps focus.
    view.rerender(<ThreeDeep a={true} b={false} c={true} />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Third action' }));

    // Top modal closes next; its opener (inside Second) is gone, so focus lands on First.
    view.rerender(<ThreeDeep a={true} b={false} c={false} />);
    expect(document.activeElement).toBe(screen.getByRole('dialog', { name: 'First' }));
    view.unmount();
  });
});

test('closing a dialog opened from an inner row button restores focus to a focusable listitem row', () => {
  const row = document.createElement('div');
  row.setAttribute('role', 'listitem');
  row.tabIndex = 0;
  const deleteBtn = document.createElement('button');
  row.append(deleteBtn);
  document.body.append(row);
  deleteBtn.focus();

  const view = render(
    <Modal title="Delete bookmark" onClose={() => {}}>
      <button>Cancel</button>
    </Modal>,
  );
  view.unmount();
  expect(document.activeElement).toBe(row);
  row.remove();
});
