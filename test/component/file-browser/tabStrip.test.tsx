import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import type { DndContextProps, Modifier } from '@dnd-kit/core';

import TabStrip, { clampTabDragX } from '../../../src/features/file-browser/TabStrip.tsx';
import { makeTab } from '../../../src/features/file-browser/panes/paneModel.ts';

const drag = vi.hoisted(() => ({ modifier: undefined as Modifier | undefined }));
vi.mock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    DndContext: (props: DndContextProps) => {
      drag.modifier = props.modifiers?.[0];
      return React.createElement(actual.DndContext, props);
    },
  };
});

afterEach(() => {
  document.documentElement.style.removeProperty('--interface-scale');
  document.documentElement.dir = '';
});

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

test('typing a tab name does not reselect and replace each previous character', async () => {
  const user = userEvent.setup({ delay: null });
  const onRename = vi.fn();
  const tab = { ...makeTab('tab-1'), name: 'Original' };

  render(
    <TabStrip
      tabs={[tab]}
      activeTabId={tab.id}
      onSelect={vi.fn()}
      onClose={vi.fn()}
      onNew={vi.fn()}
      onRename={onRename}
    />,
  );

  await user.pointer({ target: screen.getByRole('tab'), keys: '[MouseRight]' });
  const input = screen.getByRole('textbox', { name: 'tabStrip.rename' });
  await user.clear(input);
  await user.type(input, 'Renamed{Enter}');

  expect(onRename).toHaveBeenCalledWith('tab-1', 'Renamed');
});

test('a tab being renamed is not announced as unavailable', async () => {
  const user = userEvent.setup({ delay: null });
  const tab = { ...makeTab('tab-1'), name: 'Original' };
  render(
    <TabStrip
      tabs={[tab]}
      activeTabId={tab.id}
      onSelect={vi.fn()}
      onClose={vi.fn()}
      onNew={vi.fn()}
      onRename={vi.fn()}
    />,
  );

  await user.pointer({ target: screen.getByRole('tab'), keys: '[MouseRight]' });
  expect(screen.getByRole('textbox', { name: 'tabStrip.rename' })).toBeTruthy();
  expect(screen.getByRole('tab').getAttribute('aria-disabled')).toBeNull();
});

test.each([
  ['ltr', 1, 0],
  ['ltr', 1.5, 120],
  ['rtl', 1, 0],
  ['rtl', 1.5, -120],
] as const)(
  'tab drag respects the inline-start inset in %s at scale %s and scroll %s',
  (direction, scale, scrollLeft) => {
    document.documentElement.dir = direction;
    document.documentElement.style.setProperty('--interface-scale', String(scale));
    const tab = makeTab('tab-1');
    render(
      <TabStrip
        tabs={[tab]}
        activeTabId={tab.id}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onNew={vi.fn()}
      />,
    );
    const strip = screen.getByRole('tablist');
    if (direction === 'rtl') {
      strip.style.paddingRight = '10px';
    } else {
      strip.style.paddingLeft = '10px';
    }
    strip.scrollLeft = scrollLeft;
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 800 });
    vi.spyOn(strip, 'getBoundingClientRect').mockReturnValue(new DOMRect(50, 0, 400, 40));
    const args: Parameters<Modifier>[0] = {
      activatorEvent: null,
      active: null,
      draggingNodeRect: null,
      containerNodeRect: null,
      over: null,
      overlayNodeRect: null,
      scrollableAncestors: [],
      scrollableAncestorRects: [],
      windowRect: null,
      activeNodeRect: new DOMRect(200, 0, 100, 40),
      transform: { x: direction === 'rtl' ? 1000 : -1000, y: 100, scaleX: 1, scaleY: 1 },
    };
    const bounded = drag.modifier!(args);
    if (direction === 'rtl') {
      expect(300 + bounded.x).toBe(450 - 10 * scale);
      expect(drag.modifier!({ ...args, transform: { ...args.transform, x: 20 } }).x).toBe(20);
    } else {
      expect(200 + bounded.x).toBe(50 + 10 * scale);
      expect(drag.modifier!({ ...args, transform: { ...args.transform, x: -20 } }).x).toBe(-20);
    }
    expect(bounded.y).toBe(0);
  },
);
for (const os of ['Macintosh; Intel Mac OS X', 'X11; Linux x86_64']) {
  test(`local tab labels preserve backslashes on ${os}`, () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(os);
    const tab = makeTab('unix');
    tab.panes.a.kind = 'local';
    tab.panes.b.kind = 'local';
    tab.panes.a.path = '/home/back\\slash';
    render(
      <TabStrip
        tabs={[tab]}
        activeTabId={tab.id}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onNew={vi.fn()}
        onRename={vi.fn()}
      />,
    );
    expect(screen.getByRole('tab').textContent).toContain('back\\slash');
  });
}
test('clampTabDragX constrains tab dragging inside the inline-start inset and content edge in LTR and RTL', () => {
  // LTR: 2 tabs of total width 220 inside 500px viewport with 10px start inset.
  expect(
    clampTabDragX({
      transformX: -200,
      activeNodeRect: { left: 10, right: 110 },
      viewport: { left: 0, right: 500 },
      paddingStart: 10,
      scrollWidth: 220,
      scrollLeft: 0,
      scale: 1,
      rtl: false,
    }),
  ).toBe(0);
  expect(
    clampTabDragX({
      transformX: 500,
      activeNodeRect: { left: 10, right: 110 },
      viewport: { left: 0, right: 500 },
      paddingStart: 10,
      scrollWidth: 220,
      scrollLeft: 0,
      scale: 1,
      rtl: false,
    }),
  ).toBe(110);

  // RTL: tabs start at right edge (490 after 10px paddingRight) and end at 280.
  expect(
    clampTabDragX({
      transformX: 100,
      activeNodeRect: { left: 390, right: 490 },
      viewport: { left: 0, right: 500 },
      paddingStart: 10,
      scrollWidth: 220,
      scrollLeft: 0,
      scale: 1,
      rtl: true,
    }),
  ).toBe(0);
  expect(
    clampTabDragX({
      transformX: -300,
      activeNodeRect: { left: 390, right: 490 },
      viewport: { left: 0, right: 500 },
      paddingStart: 10,
      scrollWidth: 220,
      scrollLeft: 0,
      scale: 1,
      rtl: true,
    }),
  ).toBe(-110);

  // RTL scrolled left (negative scrollLeft): leftmost tab aligns with viewport.left (0).
  expect(
    clampTabDragX({
      transformX: -100,
      activeNodeRect: { left: 0, right: 100 },
      viewport: { left: 0, right: 500 },
      paddingStart: 10,
      scrollWidth: 800,
      scrollLeft: -300,
      scale: 1,
      rtl: true,
    }),
  ).toBe(0);
});

test('colored tabs tint the tab label and bookmark icon when enabled', () => {
  const tabWithIcon = makeTab('tab-1');
  tabWithIcon.panes.b.siteId = 'site-icon';
  tabWithIcon.panes.b.siteLabel = 'Production';
  tabWithIcon.panes.b.status = 'connected';
  const tabTextOnly = makeTab('tab-2');
  tabTextOnly.panes.b.siteId = 'site-text';
  tabTextOnly.panes.b.siteLabel = 'Staging';
  tabTextOnly.panes.b.status = 'connected';
  const sites = [
    {
      id: 'site-icon',
      name: 'Production',
      protocol: 'sftp' as const,
      host: 'prod.example.test',
      color: '#e88b5a',
      icon: 'server',
    },
    {
      id: 'site-text',
      name: 'Staging',
      protocol: 'sftp' as const,
      host: 'stage.example.test',
      color: '#7fc8da',
    },
  ];
  const { container, rerender } = render(
    <TabStrip
      tabs={[tabWithIcon, tabTextOnly]}
      activeTabId={tabWithIcon.id}
      sites={sites}
      colored
      onSelect={vi.fn()}
      onClose={vi.fn()}
      onNew={vi.fn()}
    />,
  );
  const items = container.querySelectorAll<HTMLElement>('.tab-strip-item');
  expect(items[0]?.querySelector<HTMLElement>('.tab-strip-label')?.style.color).toBe(
    'rgb(232, 139, 90)',
  );
  expect(items[0]?.querySelector<SVGSVGElement>('.tab-strip-content svg')?.style.color).toBe(
    'rgb(232, 139, 90)',
  );
  expect(items[1]?.querySelector<HTMLElement>('.tab-strip-label')?.style.color).toBe(
    'rgb(127, 200, 218)',
  );
  expect(items[1]?.querySelector('.tab-strip-content svg')).toBeNull();

  rerender(
    <TabStrip
      tabs={[tabWithIcon, tabTextOnly]}
      activeTabId={tabWithIcon.id}
      sites={sites}
      colored={false}
      onSelect={vi.fn()}
      onClose={vi.fn()}
      onNew={vi.fn()}
    />,
  );
  expect(items[0]?.querySelector<HTMLElement>('.tab-strip-label')?.style.color).toBe('');
  expect(items[0]?.querySelector<SVGSVGElement>('.tab-strip-content svg')?.style.color).toBe('');
  expect(items[1]?.querySelector<HTMLElement>('.tab-strip-label')?.style.color).toBe('');
});
