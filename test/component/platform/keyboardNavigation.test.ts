import { fireEvent } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { installKeyboardNavigation } from '../../../src/platform/keyboardNavigation.ts';

afterEach(() => {
  document.documentElement.removeAttribute('data-keyboard-navigation');
  document.body.replaceChildren();
});

test('installKeyboardNavigation activates cues on Tab, F6, and non-input arrow keys only', () => {
  const dispose = installKeyboardNavigation();
  try {
    const button = document.createElement('button');
    const input = document.createElement('input');
    document.body.append(button, input);

    fireEvent.keyDown(button, { key: 'Escape' });
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.keyDown(button, { key: 'Delete' });
    expect(document.documentElement.hasAttribute('data-keyboard-navigation')).toBe(false);

    // Arrow keys inside a text input move the caret without enabling focus rings.
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(document.documentElement.hasAttribute('data-keyboard-navigation')).toBe(false);

    fireEvent.keyDown(button, { key: 'ArrowDown' });
    expect(document.documentElement.hasAttribute('data-keyboard-navigation')).toBe(true);

    fireEvent.pointerDown(button);
    expect(document.documentElement.hasAttribute('data-keyboard-navigation')).toBe(false);

    fireEvent.keyDown(input, { key: 'F6' });
    expect(document.documentElement.hasAttribute('data-keyboard-navigation')).toBe(true);

    fireEvent.pointerDown(button);
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(document.documentElement.hasAttribute('data-keyboard-navigation')).toBe(true);
  } finally {
    dispose();
  }
});
