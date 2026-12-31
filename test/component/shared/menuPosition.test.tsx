import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import ToolbarOverflowMenu from '../../../src/components/ToolbarOverflowMenu.tsx';
import MenuBar from '../../../src/components/MenuBar.tsx';
import MenuItems from '../../../src/components/MenuItems.tsx';
import Modal from '../../../src/components/Modal.tsx';
import SelectMenu from '../../../src/components/SelectMenu.tsx';
import { placeBelowAnchor, useMenuPosition } from '../../../src/hooks/useMenuPosition.ts';

vi.mock('../../../src/platform/interfaceScale.ts', () => ({ getInterfaceScale: () => scale }));
let scale = 1;
const grid = { count: 9, columns: 3, cell: 30, gap: 4, padding: 5, maxRows: 3, scrollbarWidth: 0 };

afterEach(() => {
  cleanup();
  document.documentElement.dir = '';
  scale = 1;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function anchor(left: number, right: number, bottom: number) {
  const element = document.createElement('button');
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({ left, right, bottom } as DOMRect);
  return { current: element };
}

describe('appearance menu position', () => {
  test.each(['ltr', 'rtl'])('clamps both viewport edges in %s', (direction) => {
    document.documentElement.dir = direction;
    const { result, rerender } = renderHook(({ trigger }) => useMenuPosition(trigger, true, grid), {
      initialProps: { trigger: anchor(-50, -20, -10) },
    });
    expect(result.current).toEqual({ left: 8, top: 8 });
    rerender({
      trigger: anchor(window.innerWidth + 20, window.innerWidth + 50, window.innerHeight),
    });
    expect(result.current).toEqual({
      left: window.innerWidth - 116,
      top: window.innerHeight - 116,
    });
  });

  test.each(['ltr', 'rtl'])('aligns the anchor at 150 percent scale in %s', (direction) => {
    scale = 1.5;
    document.documentElement.dir = direction;
    const trigger = anchor(300, 345, 148);
    const { result } = renderHook(() => useMenuPosition(trigger, true, grid));
    expect(result.current).toEqual({ left: direction === 'rtl' ? 122 : 200, top: 100 });
  });

  test('repositions after resize and clears the position when closed', () => {
    const trigger = anchor(900, 930, 700);
    const { result, rerender, unmount } = renderHook(
      ({ open }) => useMenuPosition(trigger, open, grid),
      {
        initialProps: { open: true },
      },
    );
    const remove = vi.spyOn(window, 'removeEventListener');
    vi.stubGlobal('innerWidth', 200);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(result.current?.left).toBe(84);
    rerender({ open: false });
    expect(result.current).toBeNull();
    expect(remove).toHaveBeenCalledWith('resize', expect.any(Function));
    unmount();
  });

  test('accounts for scrolling grids and viewports smaller than the menu', () => {
    vi.stubGlobal('innerWidth', 100);
    vi.stubGlobal('innerHeight', 90);
    const trigger = anchor(80, 100, 80);
    const { result } = renderHook(() =>
      useMenuPosition(trigger, true, { ...grid, count: 20, scrollbarWidth: 10 }),
    );
    expect(result.current).toEqual({ left: 8, top: 8 });
  });
});

describe('overlay placement below an anchor', () => {
  const box = { gap: 2, margin: 8 };
  const viewport = (scale: number, rtl: boolean) => ({ width: 1200, height: 900, scale, rtl });

  test.each([1, 1.5, 2])('follows the anchor at scale %s in both directions', (scale) => {
    const rect = { left: 300 * scale, right: 360 * scale, bottom: 100 * scale };
    expect(placeBelowAnchor(rect, viewport(scale, false), box)).toEqual({
      top: 100 + 2 / scale,
      inlineStart: 300,
    });
    expect(placeBelowAnchor(rect, viewport(scale, true), box)).toEqual({
      top: 100 + 2 / scale,
      inlineStart: 1200 / scale - 360,
    });
  });

  test.each([false, true])('keeps a known box inside the bottom and side edges (rtl %s)', (rtl) => {
    const rect = { left: 1190, right: 1190, bottom: 890 };
    const placed = placeBelowAnchor(rect, viewport(1, rtl), { ...box, width: 200, height: 150 });
    expect(placed.top).toBe(900 - 150 - 8);
    expect(placed.inlineStart).toBe(rtl ? 10 : 1200 - 200 - 8);
  });

  test('an unknown size only keeps the start edges in the viewport', () => {
    expect(
      placeBelowAnchor({ left: -40, right: 1300, bottom: 890 }, viewport(1, false), box),
    ).toEqual({
      top: 892,
      inlineStart: 8,
    });
  });
});

describe('toolbar overflow menu', () => {
  test('reopening after a resize places the menu from the new viewport', () => {
    render(<ToolbarOverflowMenu items={[{ label: 'One', onClick: () => {} }]} />);
    const trigger = screen.getByRole('button');
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      left: 50,
      right: 80,
      bottom: 580,
    } as DOMRect);
    // The trigger keeps its own rectangle; everything else measures as the menu.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 100,
      height: 60,
    } as DOMRect);
    const menuTop = () => document.querySelector<HTMLElement>('.toolbar-overflow-menu')?.style.top;
    vi.stubGlobal('innerHeight', 800);
    fireEvent.click(trigger);
    expect(menuTop()).toBe('582px');
    fireEvent.click(trigger);
    vi.stubGlobal('innerHeight', 600);
    fireEvent.click(trigger);
    expect(menuTop()).toBe('532px');
  });

  test('a menu wider than the room right of its trigger is kept inside the window', () => {
    render(<ToolbarOverflowMenu items={[{ label: 'One', onClick: () => {} }]} />);
    const trigger = screen.getByRole('button');
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      left: 350,
      right: 380,
      bottom: 40,
    } as DOMRect);
    // The trigger keeps its own rectangle; everything else measures as the menu.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 200,
      height: 60,
    } as DOMRect);
    vi.stubGlobal('innerWidth', 400);
    vi.stubGlobal('innerHeight', 600);
    fireEvent.click(trigger);
    expect(
      document.querySelector<HTMLElement>('.toolbar-overflow-menu')?.style.insetInlineStart,
    ).toBe('192px');
  });
});

describe('application menu bar', () => {
  test('keeps a wide localized dropdown inside the viewport', () => {
    render(<MenuBar menus={[{ label: 'Bookmarks', items: [{ label: 'Manage bookmarks' }] }]} />);
    const trigger = screen.getByRole('menuitem', { name: 'Bookmarks' });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      left: 350,
      right: 380,
      bottom: 40,
    } as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 200,
      height: 60,
    } as DOMRect);
    vi.stubGlobal('innerWidth', 400);
    vi.stubGlobal('innerHeight', 600);
    fireEvent.click(trigger);
    expect(document.querySelector<HTMLElement>('.menu-dropdown')?.style.insetInlineStart).toBe(
      '192px',
    );
  });

  test('opens the dropdown below the menu bar bottom border rather than on top of it', () => {
    render(<MenuBar menus={[{ label: 'Help', items: [{ label: 'About' }] }]} />);
    const bar = screen.getByRole('menubar');
    const trigger = screen.getByRole('menuitem', { name: 'Help' });
    vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 800,
      bottom: 28,
    } as DOMRect);
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      left: 160,
      right: 200,
      bottom: 25,
    } as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 180,
      height: 120,
    } as DOMRect);
    vi.stubGlobal('innerWidth', 800);
    vi.stubGlobal('innerHeight', 600);
    fireEvent.click(trigger);
    expect(document.querySelector<HTMLElement>('.menu-dropdown')?.style.top).toBe('30px');
  });
});
describe('MenuItems submenu keyboard navigation and viewport clamping', () => {
  test('ArrowDown in a parent menu ignores items inside an open submenu and reaches scrollable items', () => {
    render(
      <MenuItems
        items={[
          { label: 'First', submenu: [{ label: 'Child 1' }, { label: 'Child 2' }] },
          { label: 'Second', scrollStart: true },
        ]}
        onAction={vi.fn()}
      />,
    );
    const first = screen.getByRole('menuitem', { name: 'First' });
    const second = screen.getByRole('menuitem', { name: 'Second' });
    // Open the submenu via mouse hover on the parent row while keeping focus in parent menu.
    fireEvent.mouseEnter(first.closest('.menu-item-row')!);
    expect(screen.getByRole('menuitem', { name: 'Child 1' })).toBeTruthy();
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(second);
  });

  test('submenu near the bottom edge clamps top inside window.innerHeight', () => {
    vi.stubGlobal('innerWidth', 800);
    vi.stubGlobal('innerHeight', 200);
    render(
      <MenuItems
        items={[
          {
            label: 'Parent',
            submenu: [{ label: 'One' }, { label: 'Two' }, { label: 'Three' }, { label: 'Four' }],
          },
        ]}
        onAction={vi.fn()}
      />,
    );
    const parent = screen.getByRole('menuitem', { name: 'Parent' });
    vi.spyOn(parent, 'getBoundingClientRect').mockReturnValue({
      left: 20,
      right: 160,
      top: 180,
      bottom: 204,
      width: 140,
      height: 24,
      x: 20,
      y: 180,
      toJSON: () => ({}),
    } as DOMRect);
    fireEvent.click(parent);
    const submenu = document.querySelector<HTMLElement>('.context-submenu');
    expect(submenu).toBeTruthy();
    expect(parseFloat(submenu!.style.top)).toBeLessThanOrEqual(200 - (4 * 28 + 12));
    expect(parseFloat(submenu!.style.top)).toBeGreaterThanOrEqual(0);
  });
});

describe('SelectMenu portal positioning and keyboard interaction', () => {
  const OPTIONS = [
    { value: 'one', label: 'One' },
    { value: 'two', label: 'Two' },
  ];

  const renderSelect = (onChange = vi.fn()) =>
    render(
      <div className="clipped-host" style={{ overflow: 'hidden' }}>
        <SelectMenu
          value="one"
          options={OPTIONS}
          onChange={onChange}
          label="Pick one"
          rootClassName="language-select"
          triggerClassName="language-select-trigger"
          dropdownClassName="language-select-dropdown"
          caretClassName="language-select-caret"
        />
      </div>,
    );

  test('portals dropdown into document.body and selects an option without premature outside-dismiss', () => {
    const onChange = vi.fn();
    const { container } = renderSelect(onChange);
    const trigger = screen.getByRole('button', { name: 'Pick one' });
    fireEvent.click(trigger);
    const dropdown = document.body.querySelector<HTMLElement>('.select-menu-portal');
    expect(dropdown).not.toBeNull();
    expect(dropdown!.parentElement).toBe(document.body);
    expect(container.querySelector('.select-menu-portal')).toBeNull();

    const optionTwo = screen.getByRole('option', { name: 'Two' });
    fireEvent.mouseDown(optionTwo);
    // Clicking inside the portal must not close before onClick fires.
    expect(document.body.querySelector('.select-menu-portal')).not.toBeNull();
    fireEvent.click(optionTwo);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('two');
    expect(document.body.querySelector('.select-menu-portal')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  test('Escape inside a Modal closes only the portaled SelectMenu and restores trigger focus', () => {
    const onCloseModal = vi.fn();
    render(
      <Modal title="Settings" onClose={onCloseModal}>
        <SelectMenu
          value="one"
          options={OPTIONS}
          onChange={vi.fn()}
          label="Pick one"
          rootClassName="language-select"
          triggerClassName="language-select-trigger"
          dropdownClassName="language-select-dropdown"
          caretClassName="language-select-caret"
        />
      </Modal>,
    );
    const trigger = screen.getByRole('button', { name: 'Pick one' });
    fireEvent.click(trigger);
    expect(document.body.querySelector('.select-menu-portal')).not.toBeNull();

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(document.body.querySelector('.select-menu-portal')).toBeNull();
    expect(onCloseModal).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });

  test('Tab closes the portaled SelectMenu and returns focus to its trigger', () => {
    renderSelect();
    const trigger = screen.getByRole('button', { name: 'Pick one' });
    fireEvent.click(trigger);
    const optionOne = screen.getByRole('option', { name: 'One' });
    fireEvent.keyDown(optionOne, { key: 'Tab' });
    expect(document.body.querySelector('.select-menu-portal')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  test('positions in RTL, flips above near bottom, and closes when scrolled out of view', () => {
    document.documentElement.dir = 'rtl';
    vi.stubGlobal('innerWidth', 800);
    vi.stubGlobal('innerHeight', 300);
    const { container } = renderSelect();
    const scrollHost = container.querySelector<HTMLElement>('.clipped-host')!;
    const trigger = screen.getByRole('button', { name: 'Pick one' });
    let triggerRect = { left: 500, right: 640, top: 250, bottom: 276, width: 140, height: 26 };
    vi.spyOn(trigger, 'getBoundingClientRect').mockImplementation(() => triggerRect as DOMRect);
    vi.spyOn(scrollHost, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 300,
      left: 0,
      right: 800,
      width: 800,
      height: 300,
    } as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 180,
      height: 120,
    } as DOMRect);

    fireEvent.click(trigger);
    const dropdown = document.body.querySelector<HTMLElement>('.select-menu-portal')!;
    expect(dropdown.classList.contains('open-above')).toBe(true);
    expect(dropdown.style.bottom).toBe('52px');
    // RTL insetInlineStart = viewportWidth - trigger.right = 800 - 640 = 160px.
    expect(dropdown.style.insetInlineStart).toBe('160px');

    // Scrolling the trigger past the container top closes the detached dropdown.
    triggerRect = { left: 500, right: 640, top: -30, bottom: -4, width: 140, height: 26 };
    fireEvent.scroll(scrollHost);
    expect(document.body.querySelector('.select-menu-portal')).toBeNull();
  });

  test('stays closed when disabled toggles true -> false while open and dismisses if a new Modal opens', () => {
    const { rerender } = render(
      <SelectMenu
        value="one"
        options={OPTIONS}
        onChange={vi.fn()}
        label="Pick one"
        disabled={false}
        rootClassName="language-select"
        triggerClassName="language-select-trigger"
        dropdownClassName="language-select-dropdown"
        caretClassName="language-select-caret"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Pick one' }));
    expect(document.body.querySelector('.select-menu-portal')).not.toBeNull();

    rerender(
      <SelectMenu
        value="one"
        options={OPTIONS}
        onChange={vi.fn()}
        label="Pick one"
        disabled={true}
        rootClassName="language-select"
        triggerClassName="language-select-trigger"
        dropdownClassName="language-select-dropdown"
        caretClassName="language-select-caret"
      />,
    );
    expect(document.body.querySelector('.select-menu-portal')).toBeNull();

    rerender(
      <SelectMenu
        value="one"
        options={OPTIONS}
        onChange={vi.fn()}
        label="Pick one"
        disabled={false}
        rootClassName="language-select"
        triggerClassName="language-select-trigger"
        dropdownClassName="language-select-dropdown"
        caretClassName="language-select-caret"
      />,
    );
    expect(document.body.querySelector('.select-menu-portal')).toBeNull();

    // Opening a Modal while a portaled SelectMenu is open dismisses the menu.
    fireEvent.click(screen.getByRole('button', { name: 'Pick one' }));
    expect(document.body.querySelector('.select-menu-portal')).not.toBeNull();
    rerender(
      <>
        <SelectMenu
          value="one"
          options={OPTIONS}
          onChange={vi.fn()}
          label="Pick one"
          disabled={false}
          rootClassName="language-select"
          triggerClassName="language-select-trigger"
          dropdownClassName="language-select-dropdown"
          caretClassName="language-select-caret"
        />
        <Modal title="Interrupt" onClose={vi.fn()}>
          <button type="button">OK</button>
        </Modal>
      </>,
    );
    expect(document.body.querySelector('.select-menu-portal')).toBeNull();
  });

  test('re-measures unconstrained height on resize after being clamped by maxHeight', () => {
    vi.stubGlobal('innerWidth', 800);
    vi.stubGlobal('innerHeight', 200);
    renderSelect();
    const trigger = screen.getByRole('button', { name: 'Pick one' });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      left: 40,
      right: 180,
      top: 40,
      bottom: 66,
      width: 140,
      height: 26,
    } as DOMRect);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => {
      const portal = document.body.querySelector<HTMLElement>('.select-menu-portal');
      const clamped = portal?.style.maxHeight ? parseFloat(portal.style.maxHeight) : 240;
      return { width: 180, height: Math.min(240, clamped) } as DOMRect;
    });

    fireEvent.click(trigger);
    const dropdown = document.body.querySelector<HTMLElement>('.select-menu-portal')!;
    expect(dropdown.hasAttribute('data-measuring')).toBe(false);
    // spaceBelow = 200 - 66 - 2 - 8 = 124px -> clamped to 124px.
    expect(dropdown.style.maxHeight).toBe('124px');

    // Growing the window to 260px leaves 184px below (still < 240px) — must stay clamped to 184px.
    vi.stubGlobal('innerHeight', 260);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(dropdown.style.maxHeight).toBe('184px');
  });
});

describe('submenu direction class', () => {
  test('adds open-left when a submenu flips to the left of its parent item', () => {
    vi.stubGlobal('innerWidth', 500);
    vi.stubGlobal('innerHeight', 400);
    render(
      <MenuItems
        items={[
          {
            id: 'parent',
            label: 'Move to',
            submenu: [{ id: 'child', label: 'Inbox', onClick: vi.fn() }],
          },
          { id: 'other', label: 'Rename', onClick: vi.fn() },
        ]}
        onAction={vi.fn()}
      />,
    );
    const parentBtn = screen.getByRole('menuitem', { name: 'Move to' });
    const otherBtn = screen.getByRole('menuitem', { name: 'Rename' });
    const rectSpy = vi.spyOn(parentBtn, 'getBoundingClientRect').mockReturnValue({
      left: 340,
      right: 480,
      top: 40,
      bottom: 68,
      width: 140,
      height: 28,
    } as DOMRect);
    fireEvent.mouseEnter(parentBtn.parentElement!);
    const flipped = document.querySelector<HTMLElement>('.context-submenu')!;
    expect(flipped.classList.contains('open-left')).toBe(true);

    // Close and reopen where room exists on the right: open-left is omitted.
    fireEvent.mouseEnter(otherBtn.parentElement!);
    rectSpy.mockReturnValue({
      left: 40,
      right: 180,
      top: 40,
      bottom: 68,
      width: 140,
      height: 28,
    } as DOMRect);
    fireEvent.mouseEnter(parentBtn.parentElement!);
    const rightSubmenu = document.querySelector<HTMLElement>('.context-submenu')!;
    expect(rightSubmenu.classList.contains('open-left')).toBe(false);
  });
});
