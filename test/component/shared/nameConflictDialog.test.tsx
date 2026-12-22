import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import NameConflictDialog from '../../../src/components/NameConflictDialog.tsx';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

test('name conflict titles clearly, focuses Skip by default and applies the checked action to the remainder', () => {
  const decide = vi.fn();
  render(
    <NameConflictDialog name="file.txt" remaining={2} onDecision={decide} onClose={vi.fn()} />,
  );
  expect(screen.getByRole('dialog', { name: 'confirm.nameConflictTitle' })).toBeTruthy();
  const skip = screen.getByRole('button', { name: 'confirm.skipLabel' });
  expect(document.activeElement).toBe(skip);
  expect(screen.getByRole('button', { name: 'confirm.overwriteLabel' })).toBeTruthy();
  fireEvent.click(screen.getByRole('checkbox', { name: 'confirm.applyToAllRemaining' }));
  fireEvent.click(screen.getByRole('button', { name: 'confirm.createCopyLabel' }));
  expect(decide).toHaveBeenCalledWith({ action: 'copy', applyToAll: true });
});

test('Escape skips only the current file and a single conflict has no apply-all checkbox', () => {
  const close = vi.fn();
  render(<NameConflictDialog name="file.txt" remaining={0} onDecision={vi.fn()} onClose={close} />);
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();
});

test('folder conflict uses alertdialog, focuses Skip, offers all four actions and warns when folders remain', () => {
  const decide = vi.fn();
  render(
    <NameConflictDialog
      name="Projects"
      remaining={2}
      kind="folder"
      remainingIncludesFolders
      onDecision={decide}
      onClose={vi.fn()}
    />,
  );
  const dialog = screen.getByRole('alertdialog', { name: 'confirm.mergeFolderTitle' });
  const describedBy = dialog.getAttribute('aria-describedby');
  expect(describedBy).toBeTruthy();
  expect(document.getElementById(describedBy!)?.textContent).toBe('confirm.mergeFolder');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'confirm.skipLabel' }));
  expect(screen.getByRole('button', { name: 'confirm.createCopyLabel' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'confirm.mergeLabel' })).toBeTruthy();
  fireEvent.click(screen.getByRole('checkbox', { name: 'confirm.applyToAllRemainingWithFolders' }));
  fireEvent.click(screen.getByRole('button', { name: 'confirm.mergeSkipLabel' }));
  expect(decide).toHaveBeenCalledWith({ action: 'mergeSkip', applyToAll: true });
});

test('non-mergeable remote folder move offers only Skip and Create a copy without destructive replace', () => {
  const decide = vi.fn();
  render(
    <NameConflictDialog
      name="Projects"
      remaining={0}
      kind="folder"
      allowMerge={false}
      onDecision={decide}
      onClose={vi.fn()}
    />,
  );
  const dialog = screen.getByRole('alertdialog', { name: 'confirm.mergeFolderTitle' });
  const describedBy = dialog.getAttribute('aria-describedby');
  expect(document.getElementById(describedBy!)?.textContent).toBe('confirm.folderExistsNoMerge');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'confirm.skipLabel' }));
  expect(screen.queryByRole('button', { name: 'confirm.mergeSkipLabel' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'confirm.mergeLabel' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'confirm.overwriteLabel' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'confirm.createCopyLabel' }));
  expect(decide).toHaveBeenCalledWith({ action: 'copy', applyToAll: false });
});

test('remounting with a new key resets applyToAll and restores focus to Skip for sequential conflicts', () => {
  const decide = vi.fn();
  const { rerender } = render(
    <NameConflictDialog
      key={1}
      name="report.pdf"
      remaining={1}
      remainingIncludesFolders
      onDecision={decide}
      onClose={vi.fn()}
    />,
  );
  const checkbox = screen.getByRole('checkbox', {
    name: 'confirm.applyToAllRemainingWithFolders',
  }) as HTMLInputElement;
  fireEvent.click(checkbox);
  expect(checkbox.checked).toBe(true);
  const overwrite = screen.getByRole('button', { name: 'confirm.overwriteLabel' });
  overwrite.focus();
  expect(document.activeElement).toBe(overwrite);

  rerender(
    <NameConflictDialog
      key={2}
      name="Projects"
      remaining={1}
      kind="folder"
      remainingIncludesFolders
      onDecision={decide}
      onClose={vi.fn()}
    />,
  );
  const nextCheckbox = screen.getByRole('checkbox', {
    name: 'confirm.applyToAllRemainingWithFolders',
  }) as HTMLInputElement;
  expect(nextCheckbox.checked).toBe(false);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'confirm.skipLabel' }));
});

test('file conflict shows folder warning checkbox when remaining conflicts include folders', () => {
  const decide = vi.fn();
  render(
    <NameConflictDialog
      name="report.pdf"
      remaining={1}
      remainingIncludesFolders
      onDecision={decide}
      onClose={vi.fn()}
    />,
  );
  const dialog = screen.getByRole('dialog', { name: 'confirm.nameConflictTitle' });
  const describedBy = dialog.getAttribute('aria-describedby');
  expect(document.getElementById(describedBy!)?.textContent).toBe('confirm.overwriteSingleExists');
  expect(screen.queryByRole('button', { name: 'confirm.mergeSkipLabel' })).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: 'confirm.applyToAllRemainingWithFolders' }));
  fireEvent.click(screen.getByRole('button', { name: 'confirm.overwriteLabel' }));
  expect(decide).toHaveBeenCalledWith({ action: 'overwrite', applyToAll: true });
});
