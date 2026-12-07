import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import SegmentedControl from '../../../src/features/settings/components/SegmentedControl.tsx';

const OPTIONS = [
  { value: 'auto', label: 'Auto' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
] as const;

afterEach(() => {
  document.documentElement.dir = '';
});

function ControlledSegmented({ initial = 'auto' }: { initial?: 'auto' | 'light' | 'dark' }) {
  const [value, setValue] = useState<'auto' | 'light' | 'dark'>(initial);
  return <SegmentedControl value={value} onChange={setValue} options={OPTIONS} />;
}

test('SegmentedControl uses roving tabIndex and arrow/Home/End keys in LTR', () => {
  render(<ControlledSegmented />);
  const radios = screen.getAllByRole('radio');
  expect(radios.map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);

  radios[0]!.focus();
  fireEvent.keyDown(radios[0]!, { key: 'ArrowRight' });
  expect(radios[1]!.getAttribute('aria-checked')).toBe('true');
  expect(document.activeElement).toBe(radios[1]);
  expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0, -1]);

  fireEvent.keyDown(radios[1]!, { key: 'End' });
  expect(radios[2]!.getAttribute('aria-checked')).toBe('true');
  expect(document.activeElement).toBe(radios[2]);

  fireEvent.keyDown(radios[2]!, { key: 'ArrowDown' });
  expect(radios[0]!.getAttribute('aria-checked')).toBe('true');
  expect(document.activeElement).toBe(radios[0]);

  fireEvent.keyDown(radios[0]!, { key: 'ArrowUp' });
  expect(radios[2]!.getAttribute('aria-checked')).toBe('true');
  expect(document.activeElement).toBe(radios[2]);

  fireEvent.keyDown(radios[2]!, { key: 'Home' });
  expect(radios[0]!.getAttribute('aria-checked')).toBe('true');
  expect(document.activeElement).toBe(radios[0]);
});

test('SegmentedControl mirrors ArrowLeft and ArrowRight in RTL', () => {
  document.documentElement.dir = 'rtl';
  render(<ControlledSegmented />);
  const radios = screen.getAllByRole('radio');

  radios[0]!.focus();
  fireEvent.keyDown(radios[0]!, { key: 'ArrowLeft' });
  expect(radios[1]!.getAttribute('aria-checked')).toBe('true');
  expect(document.activeElement).toBe(radios[1]);

  fireEvent.keyDown(radios[1]!, { key: 'ArrowRight' });
  expect(radios[0]!.getAttribute('aria-checked')).toBe('true');
  expect(document.activeElement).toBe(radios[0]);
});
