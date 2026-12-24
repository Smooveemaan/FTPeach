import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import NameConflictDialog from '../../../src/components/NameConflictDialog.tsx';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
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

test('folder conflict uses alertdialog, focuses Skip, offers 3 merge modes via segmented control and 3 footer buttons', () => {
  const decide = vi.fn();
  render(
    <NameConflictDialog
      name="Projects"
      remaining={2}
      kind="folder"
      remainingIncludesFolders
      source={{ path: 'C:\\src\\Projects' }}
      destination={{ path: '/srv/Projects' }}
      onDecision={decide}
      onClose={vi.fn()}
    />,
  );
  const dialog = screen.getByRole('alertdialog', { name: 'confirm.mergeFolderTitle' });
  const describedBy = dialog.getAttribute('aria-describedby');
  expect(describedBy).toBeTruthy();
  expect(document.getElementById(describedBy!)?.textContent).toBe('confirm.mergeFolder');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'confirm.skipLabel' }));
  expect(screen.getByRole('region', { name: 'confirm.conflictSource' }).textContent).toContain(
    'C:\\src',
  );
  expect(screen.getByRole('region', { name: 'confirm.conflictDestination' }).textContent).toContain(
    '/srv',
  );
  expect(screen.getByRole('button', { name: 'confirm.createCopyLabel' })).toBeTruthy();
  const mergeButton = screen.getByRole('button', { name: 'confirm.mergeActionLabel' });
  // Safe default mode (Keep existing) does not style Merge as destructive.
  expect(mergeButton.classList.contains('btn-danger')).toBe(false);
  fireEvent.click(screen.getByRole('radio', { name: 'confirm.mergeModeOverwrite' }));
  expect(mergeButton.classList.contains('btn-danger')).toBe(true);
  fireEvent.click(screen.getByRole('radio', { name: 'confirm.mergeModeKeep' }));
  expect(mergeButton.classList.contains('btn-danger')).toBe(false);

  fireEvent.click(screen.getByRole('checkbox', { name: 'confirm.applyToAllRemainingWithFolders' }));
  fireEvent.click(mergeButton);
  expect(decide).toHaveBeenCalledWith({ action: 'mergeSkip', applyToAll: true });
});

test('non-mergeable remote folder move offers only Skip and Create a copy without merge controls', () => {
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
  expect(screen.queryByRole('radiogroup')).toBeNull();
  expect(screen.queryByRole('button', { name: 'confirm.mergeActionLabel' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'confirm.overwriteLabel' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'confirm.createCopyLabel' }));
  expect(decide).toHaveBeenCalledWith({ action: 'copy', applyToAll: false });
});

test('remounting with a new key resets applyToAll, mergeMode and restores focus to Skip for sequential conflicts', () => {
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
  expect(screen.queryByRole('button', { name: 'confirm.mergeActionLabel' })).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: 'confirm.applyToAllRemainingWithFolders' }));
  fireEvent.click(screen.getByRole('button', { name: 'confirm.overwriteLabel' }));
  expect(decide).toHaveBeenCalledWith({ action: 'overwrite', applyToAll: true });
});

test('file conflict compares source and destination in an open table, formats exact dates with seconds, and scopes Resume and Only if newer', () => {
  const decide = vi.fn();
  const formatDate = (value: string | number | null | undefined) => `coarse:${String(value)}`;
  const formatExactDate = (value: string | number | null | undefined) => `exact:${String(value)}`;
  const { rerender } = render(
    <NameConflictDialog
      name="archive.tar.gz"
      remaining={1}
      source={{
        path: 'C:\\work\\archive.tar.gz',
        size: 4096,
        modifiedAt: '2026-06-02T10:00:05Z',
        modifiedAtPrecision: 'exact',
      }}
      destination={{
        path: '/srv/archive.tar.gz',
        size: 2048,
        modifiedAt: '2026-06-01T10:00:00Z',
        modifiedAtPrecision: 'exact',
      }}
      resumableBytes={1536}
      formatDate={formatDate}
      formatExactDate={formatExactDate}
      onDecision={decide}
      onClose={vi.fn()}
    />,
  );

  const sourcePane = screen.getByRole('region', { name: 'confirm.conflictSource' });
  const destPane = screen.getByRole('region', { name: 'confirm.conflictDestination' });
  expect(sourcePane.textContent).toContain('C:\\work');
  expect(sourcePane.textContent).not.toContain('archive.tar.gz');
  expect(destPane.textContent).toContain('/srv');
  expect(sourcePane.textContent).toContain('4,096');
  expect(sourcePane.textContent).toContain('exact:2026-06-02T10:00:05Z');
  expect(sourcePane.textContent).toContain('confirm.conflictNewer');
  expect(sourcePane.textContent).toContain('confirm.conflictLarger');
  expect(destPane.textContent).not.toContain('confirm.conflictNewer');
  expect(destPane.textContent).not.toContain('confirm.conflictLarger');

  fireEvent.click(screen.getByRole('button', { name: 'confirm.resumeLabel' }));
  expect(decide).toHaveBeenLastCalledWith({ action: 'resume', applyToAll: false });

  fireEvent.click(screen.getByRole('button', { name: 'confirm.overwriteIfNewerLabel' }));
  expect(decide).toHaveBeenLastCalledWith({ action: 'overwriteIfNewer', applyToAll: false });

  // Single file (remaining === 0) with exact 1s-boundary timestamps hides Only if newer and explains the 1-second reason.
  rerender(
    <NameConflictDialog
      key={2}
      name="archive.tar.gz"
      remaining={0}
      source={{
        path: 'C:\\work\\archive.tar.gz',
        size: 4096,
        modifiedAt: '2026-06-02T10:00:01Z',
        modifiedAtPrecision: 'exact',
      }}
      destination={{
        path: '/srv/archive.tar.gz',
        size: 4096,
        modifiedAt: '2026-06-02T10:00:00Z',
        modifiedAtPrecision: 'exact',
      }}
      uncertainTimestamp
      formatDate={formatDate}
      formatExactDate={formatExactDate}
      onDecision={decide}
      onClose={vi.fn()}
    />,
  );
  expect(screen.queryByRole('button', { name: 'confirm.resumeLabel' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'confirm.overwriteIfNewerLabel' })).toBeNull();
  expect(screen.getByText('confirm.conflictWithinOneSecond')).toBeTruthy();

  // Coarse server timestamp uses coarse formatter, marks approximate, and explains missing seconds.
  rerender(
    <NameConflictDialog
      key={3}
      name="archive.tar.gz"
      remaining={0}
      source={{
        path: 'C:\\work\\archive.tar.gz',
        size: 4096,
        modifiedAt: '2026-06-02T10:00:05Z',
        modifiedAtPrecision: 'exact',
      }}
      destination={{
        path: '/srv/archive.tar.gz',
        size: 4096,
        modifiedAt: '2026-06-01T10:00:00Z',
        modifiedAtPrecision: 'coarse',
      }}
      uncertainTimestamp
      formatDate={formatDate}
      formatExactDate={formatExactDate}
      onDecision={decide}
      onClose={vi.fn()}
    />,
  );
  expect(screen.getByText('confirm.conflictNoExactSeconds')).toBeTruthy();
  const coarseDest = screen.getByRole('region', { name: 'confirm.conflictDestination' });
  expect(coarseDest.textContent).toContain('coarse:2026-06-01T10:00:00Z');
  expect(coarseDest.textContent).toContain('confirm.conflictApproximateDate');
});

test('folder merge segmented control switches to Overwrite if newer and submits overwriteIfNewer on Merge', () => {
  const decide = vi.fn();
  render(
    <NameConflictDialog
      name="Projects"
      remaining={0}
      kind="folder"
      allowMerge
      onDecision={decide}
      onClose={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole('radio', { name: 'confirm.mergeModeIfNewer' }));
  fireEvent.click(screen.getByRole('button', { name: 'confirm.mergeActionLabel' }));
  expect(decide).toHaveBeenCalledWith({ action: 'overwriteIfNewer', applyToAll: false });
});

test('advancing conflictId resets applyToAll and focus without unmounting the modal overlay', () => {
  const decide = vi.fn();
  const { container, rerender } = render(
    <NameConflictDialog
      conflictId={1}
      name="first.txt"
      remaining={1}
      onDecision={decide}
      onClose={vi.fn()}
    />,
  );
  const overlayBefore = container.querySelector('.modal-overlay');
  const checkbox = screen.getByRole('checkbox', {
    name: 'confirm.applyToAllRemaining',
  }) as HTMLInputElement;
  fireEvent.click(checkbox);
  expect(checkbox.checked).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'confirm.overwriteLabel' }));
  expect(decide).toHaveBeenCalledTimes(1);
  // Rapid duplicate click before the next conflict arrives is ignored.
  fireEvent.click(screen.getByRole('button', { name: 'confirm.overwriteLabel' }));
  expect(decide).toHaveBeenCalledTimes(1);

  rerender(
    <NameConflictDialog
      conflictId={2}
      name="second.txt"
      remaining={0}
      onDecision={decide}
      onClose={vi.fn()}
    />,
  );
  expect(container.querySelector('.modal-overlay')).toBe(overlayBefore);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'confirm.skipLabel' }));
  fireEvent.click(screen.getByRole('button', { name: 'confirm.skipLabel' }));
  expect(decide).toHaveBeenCalledTimes(2);
});
