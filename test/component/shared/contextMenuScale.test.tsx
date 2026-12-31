// Native WebView zoom keeps pointer, viewport and authored CSS coordinates
// aligned, so menu placement uses raw viewport values at every preference.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import ContextMenu from '../../../src/components/ContextMenu.tsx';
import Modal from '../../../src/components/Modal.tsx';
import { applyInterfaceScale } from '../../../src/platform/interfaceScale.ts';

const ITEMS = [{ label: 'One', onClick: () => {} }];

function setViewport(width: number, height: number): void {
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('innerHeight', height);
}

afterEach(() => {
  cleanup();
  document.documentElement.style.removeProperty('--interface-scale');
  delete document.documentElement.dataset.interfaceScale;
  vi.unstubAllGlobals();
});

function menuElement(): HTMLElement {
  const menu = document.body.querySelector<HTMLElement>('.context-menu');
  if (!menu) throw new Error('Context menu was not rendered.');
  return menu;
}

describe('ContextMenu scale-aware positioning', () => {
  test('portals directly into document.body so clipped ancestors cannot crop it', () => {
    setViewport(1000, 800);
    const { container } = render(
      <div style={{ overflow: 'hidden' }}>
        <ContextMenu x={100} y={120} items={ITEMS} onClose={() => {}} />
      </div>,
    );
    expect(container.querySelector('.context-menu')).toBeNull();
    expect(menuElement().parentElement).toBe(document.body);
  });

  test('Tab inside a Modal closes ContextMenu and restores focus to the modal trigger without wrapping to the modal edge', () => {
    setViewport(1000, 800);
    const onClose = vi.fn();
    const { rerender } = render(
      <Modal title="Sites" onClose={vi.fn()}>
        <button type="button">Row trigger</button>
        <button type="button">Next control</button>
      </Modal>,
    );
    const trigger = screen.getByRole('button', { name: 'Row trigger' });
    trigger.focus();
    rerender(
      <Modal title="Sites" onClose={vi.fn()}>
        <button type="button">Row trigger</button>
        <button type="button">Next control</button>
        <ContextMenu x={100} y={120} items={ITEMS} onClose={onClose} />
      </Modal>,
    );
    const menuItem = screen.getByRole('menuitem', { name: 'One' });
    fireEvent.keyDown(menuItem, { key: 'Tab' });
    expect(onClose).toHaveBeenCalledOnce();
    // Restored to the trigger inside dialogRef before Modal's Tab listener runs,
    // so Modal does not treat focus as outside and yank it to the close button.
    expect(document.activeElement).toBe(trigger);
  });

  test('at 100% scale, position matches the raw click coordinates', () => {
    setViewport(1000, 800);
    render(<ContextMenu x={100} y={120} items={ITEMS} onClose={() => {}} />);
    const style = menuElement().style;
    expect(style.left).toBe('100px');
    expect(style.top).toBe('120px');
  });

  test('at 150% native scale, position remains in viewport coordinates', async () => {
    setViewport(1000, 800);
    await applyInterfaceScale(150);
    render(<ContextMenu x={300} y={300} items={ITEMS} onClose={() => {}} />);
    const style = menuElement().style;
    expect(style.left).toBe('300px');
    expect(style.top).toBe('300px');
  });

  test('at 150% native scale, edge clamping uses viewport coordinates', async () => {
    setViewport(1000, 800);
    await applyInterfaceScale(150);
    render(<ContextMenu x={990} y={790} items={ITEMS} onClose={() => {}} />);
    const style = menuElement().style;
    const localWidth = 1000;
    const localHeight = 800;
    expect(parseFloat(style.left)).toBeCloseTo(localWidth - 220, 5);
    expect(parseFloat(style.top)).toBeCloseTo(localHeight - ITEMS.length * 28 - 40, 5);
  });

  test('a button menu without room below opens upward from the button', () => {
    setViewport(1000, 800);
    render(<ContextMenu x={100} y={782} aboveY={756} items={ITEMS} onClose={() => {}} />);
    const menu = menuElement();
    expect(menu.classList.contains('open-above')).toBe(true);
    expect(menu.style.top).toBe('');
    expect(menu.style.bottom).toBe(`${800 - 756}px`);
  });

  test('a button menu with room below still opens downward', () => {
    setViewport(1000, 800);
    render(<ContextMenu x={100} y={120} aboveY={94} items={ITEMS} onClose={() => {}} />);
    const menu = menuElement();
    expect(menu.classList.contains('open-above')).toBe(false);
    expect(menu.style.top).toBe('120px');
  });
});
