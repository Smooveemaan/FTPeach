import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import PathBar from '../../../src/features/file-browser/components/PathBar.tsx';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  document.documentElement.dir = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const crumbs = ['/', '/a', '/a/b', '/a/b/c', '/a/b/c/d'].map((path) => ({
  path,
  label: path.split('/').at(-1) || '/',
}));

test('the ellipsis of a path that does not fit lists the folders it hides, nearest first', () => {
  // jsdom lays nothing out: every crumb and separator is 100 wide in a bar of 350,
  // which leaves room for the root, the ellipsis and the last folder.
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 100,
    left: 100,
    right: 200,
    top: 40,
    bottom: 64,
  } as DOMRect);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(350);
  const onCrumbClick = vi.fn();
  const onPathSubmit = vi.fn();
  render(
    <PathBar
      kind="remote"
      crumbs={crumbs}
      onCrumbClick={onCrumbClick}
      onPathSubmit={onPathSubmit}
    />,
  );

  const shown = [...document.querySelectorAll('.pane-path:not(.pane-path-measure) > .crumb')];
  expect(shown.map((crumb) => crumb.textContent)).toEqual(['/', '…', 'd']);
  expect(shown[1]!.getAttribute('aria-label')).toBe('filePane.hiddenFoldersAriaLabel');
  fireEvent.click(shown[1]!);
  const items = screen.getAllByRole('menuitem');
  expect(items.map((item) => item.textContent)).toEqual(['c', 'b', 'a']);
  // The Move to list: the nearest folder takes focus, arrows move on.
  expect(document.activeElement).toBe(items[0]);
  fireEvent.keyDown(items[0]!, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(items[1]);
  fireEvent.click(items[1]!);
  expect(onCrumbClick).toHaveBeenCalledExactlyOnceWith('/a/b');
  expect(screen.queryByRole('menu')).toBeNull();
  // The click belongs to the crumb: the bar does not turn into the path field.
  expect(screen.queryByRole('textbox')).toBeNull();
});

test('in RTL, the hidden-crumbs menu anchors to the ellipsis right edge instead of left', () => {
  document.documentElement.dir = 'rtl';
  vi.stubGlobal('innerWidth', 1000);
  vi.stubGlobal('innerHeight', 800);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 100,
    left: 600,
    right: 700,
    top: 40,
    bottom: 64,
  } as DOMRect);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(350);
  render(<PathBar kind="remote" crumbs={crumbs} onCrumbClick={vi.fn()} onPathSubmit={vi.fn()} />);

  const shown = [...document.querySelectorAll('.pane-path:not(.pane-path-measure) > .crumb')];
  fireEvent.click(shown[1]!);
  const menu = document.body.querySelector<HTMLElement>('.path-hidden-menu');
  expect(menu).not.toBeNull();
  // ContextMenu places RTL menus via `right = viewportWidth - rect.right` = 1000 - 700 = 300px.
  expect(menu!.style.right).toBe('300px');
  expect(menu!.style.left).toBe('');
});

test('the path field hands the keys to the list on Enter and back to the bar on Escape', () => {
  const onPathSubmit = vi.fn();
  render(
    <div className="pane" tabIndex={0}>
      <PathBar kind="local" crumbs={crumbs} onCrumbClick={vi.fn()} onPathSubmit={onPathSubmit} />
    </div>,
  );
  const bar = screen.getByRole('button', { name: 'filePane.editPathAriaLabel' });

  fireEvent.keyDown(bar, { key: 'Enter' });
  const input = screen.getByRole('textbox', { name: 'filePane.editPathAriaLabel' });
  fireEvent.change(input, { target: { value: '/a/b' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onPathSubmit).toHaveBeenCalledExactlyOnceWith('/a/b');
  expect(document.activeElement).toBe(document.querySelector('.pane'));

  fireEvent.keyDown(bar, { key: 'Enter' });
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(document.activeElement).toBe(bar);
  expect(onPathSubmit).toHaveBeenCalledOnce();
});

test('clicking the drive crumb navigates to root, while clicking chevron opens drive menu', () => {
  const onCrumbClick = vi.fn();
  const onDriveMenuOpen = vi.fn();
  const { container } = render(
    <PathBar
      kind="local"
      crumbs={[
        { path: '/', label: 'Macintosh HD' },
        { path: '/Users', label: 'Users' },
      ]}
      onCrumbClick={onCrumbClick}
      onDriveMenuOpen={onDriveMenuOpen}
      onPathSubmit={vi.fn()}
    />,
  );

  expect(screen.getByRole('navigation', { name: 'filePane.pathAriaLabel' })).toBeTruthy();
  // Never nest interactive buttons inside another button (WCAG / HTML validity).
  expect(container.querySelector('button button, [role="button"] button')).toBeNull();

  const driveCrumb = document.querySelector('.pane-path:not(.pane-path-measure) .crumb-drive')!;
  const driveLabel = screen.getByRole('button', { name: 'Macintosh HD' });
  const chevron = screen.getByRole('button', { name: 'filePane.changeDriveTooltip' });

  fireEvent.click(driveCrumb);
  expect(onCrumbClick).toHaveBeenCalledExactlyOnceWith('/');
  expect(onDriveMenuOpen).not.toHaveBeenCalled();

  onCrumbClick.mockClear();

  fireEvent.click(driveLabel);
  expect(onCrumbClick).toHaveBeenCalledExactlyOnceWith('/');
  expect(onDriveMenuOpen).not.toHaveBeenCalled();

  onCrumbClick.mockClear();

  fireEvent.click(chevron);
  expect(onDriveMenuOpen).toHaveBeenCalledOnce();
  expect(onCrumbClick).not.toHaveBeenCalled();
});

test('path bar keeps one Tab stop, navigates with arrows/Home/End and lets Alt+Arrow bubble to pane', () => {
  const onParentKeyDown = vi.fn();
  render(
    <div className="pane" onKeyDown={onParentKeyDown}>
      <PathBar
        kind="local"
        crumbs={[
          { path: 'C:\\', label: 'C:' },
          { path: 'C:\\Users', label: 'Users' },
        ]}
        onCrumbClick={vi.fn()}
        onDriveMenuOpen={vi.fn()}
        onPathSubmit={vi.fn()}
      />
    </div>,
  );

  const drive = screen.getByRole('button', { name: 'C:' });
  const chevron = screen.getByRole('button', { name: 'filePane.changeDriveTooltip' });
  const users = screen.getByRole('button', { name: 'Users' });
  const edit = screen.getByRole('button', { name: 'filePane.editPathAriaLabel' });

  expect([drive.tabIndex, chevron.tabIndex, users.tabIndex, edit.tabIndex]).toEqual([
    0, -1, -1, -1,
  ]);

  drive.focus();
  fireEvent.keyDown(drive, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(chevron);
  fireEvent.keyDown(chevron, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(users);
  fireEvent.keyDown(users, { key: 'End' });
  expect(document.activeElement).toBe(edit);
  fireEvent.keyDown(edit, { key: 'Home' });
  expect(document.activeElement).toBe(drive);
  // Plain arrows stay inside the path bar and do not bubble to the pane.
  expect(onParentKeyDown).not.toHaveBeenCalled();

  // Alt+ArrowLeft is a pane navigation shortcut and must bubble through.
  fireEvent.keyDown(drive, { key: 'ArrowLeft', altKey: true });
  expect(document.activeElement).toBe(drive);
  expect(onParentKeyDown).toHaveBeenCalledOnce();
});
