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
