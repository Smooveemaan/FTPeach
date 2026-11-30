import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildNativeAppMenuModel,
  dispatchNativeAppMenuAction,
  macDisplayToMuda,
} from '../../../src/app/useNativeAppMenu.ts';

test('macDisplayToMuda parses macOS shortcut representations into muda accelerators', () => {
  assert.equal(macDisplayToMuda('⌘T'), 'Cmd+T');
  assert.equal(macDisplayToMuda('⌘N'), 'Cmd+N');
  assert.equal(macDisplayToMuda('⌘W'), 'Cmd+W');
  assert.equal(macDisplayToMuda('⌘R'), 'Cmd+R');
  assert.equal(macDisplayToMuda('⇧⌘T'), 'Cmd+Shift+T');
  assert.equal(macDisplayToMuda('⇧⌘N'), 'Cmd+Shift+N');
  assert.equal(macDisplayToMuda('⇧⌘S'), 'Cmd+Shift+S');
  assert.equal(macDisplayToMuda('⌘,'), 'Cmd+Comma');
  assert.equal(macDisplayToMuda('⇧⌘.'), 'Cmd+Shift+Period');
  assert.equal(macDisplayToMuda('⌥⌘T'), 'Cmd+Alt+T');
  assert.equal(macDisplayToMuda('⌘Return'), 'Cmd+Enter');
  assert.equal(macDisplayToMuda('⌃⌘A'), 'Cmd+Ctrl+A');
  assert.equal(macDisplayToMuda('⌘+'), 'Cmd+Equal');
  assert.equal(macDisplayToMuda('⌘-'), 'Cmd+Minus');
  assert.equal(macDisplayToMuda('⌘0'), 'Cmd+0');
  assert.equal(macDisplayToMuda('Ctrl+Shift+T'), 'Ctrl+Shift+T');
});

test('macDisplayToMuda handles empty, missing, or bare strings safely', () => {
  assert.equal(macDisplayToMuda(undefined), undefined);
  assert.equal(macDisplayToMuda(''), undefined);
  assert.equal(macDisplayToMuda('   '), undefined);
});

test('native menu model and action dispatcher block non-quit commands while a modal is open', () => {
  const ran: string[] = [];
  const menus = [
    {
      id: 'file',
      label: 'File',
      items: [
        { id: 'new-tab', label: 'New Tab', shortcut: '⌘T', onClick: () => ran.push('new-tab') },
        {
          id: 'open-settings',
          label: 'Settings',
          shortcut: '⌘,',
          onClick: () => ran.push('settings'),
        },
        { id: 'quit', label: 'Quit', onClick: () => ran.push('quit') },
      ],
    },
  ];

  const open = buildNativeAppMenuModel(menus, true);
  assert.equal(open.model.menus[0]!.items[0]!.disabled, true);
  assert.equal(open.model.menus[0]!.items[1]!.disabled, true);
  assert.equal(open.model.menus[0]!.items[2]!.disabled, undefined);

  dispatchNativeAppMenuAction('new-tab', {
    modalOpen: true,
    callbacks: open.callbacks,
    onAbout: () => ran.push('about'),
  });
  dispatchNativeAppMenuAction('about', {
    modalOpen: true,
    callbacks: open.callbacks,
    onAbout: () => ran.push('about'),
  });
  dispatchNativeAppMenuAction('quit', {
    modalOpen: true,
    callbacks: open.callbacks,
    onAbout: () => ran.push('about'),
  });
  assert.deepEqual(ran, ['quit']);

  dispatchNativeAppMenuAction('new-tab', {
    modalOpen: false,
    callbacks: open.callbacks,
    onAbout: () => ran.push('about'),
  });
  dispatchNativeAppMenuAction('about', {
    modalOpen: false,
    callbacks: open.callbacks,
    onAbout: () => ran.push('about'),
  });
  assert.deepEqual(ran, ['quit', 'new-tab', 'about']);
});
