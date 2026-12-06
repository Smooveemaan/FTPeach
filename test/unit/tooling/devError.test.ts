import assert from 'node:assert/strict';
import test from 'node:test';
import {
  generateErrorText,
  MAX_DEV_ERROR_LINES,
  parseDevErrorArg,
} from '../../../scripts/dev-error.ts';

test('parseDevErrorArg parses target:lines, defaults to 1, and handles clear', () => {
  assert.deepEqual(parseDevErrorArg('sites:3'), { target: 'sites', lines: 3 });
  assert.deepEqual(parseDevErrorArg('pane-a:6'), { target: 'pane-a', lines: 6 });
  assert.deepEqual(parseDevErrorArg('pane-b'), { target: 'pane-b', lines: 1 });
  assert.deepEqual(parseDevErrorArg('app:0'), { target: 'app', lines: 0 });
  assert.deepEqual(parseDevErrorArg('settings:2'), { target: 'settings', lines: 2 });
  assert.deepEqual(parseDevErrorArg('all:4'), { target: 'all', lines: 4 });
  assert.deepEqual(parseDevErrorArg('clear'), { target: 'clear', lines: 0 });
});

test('parseDevErrorArg rejects unknown targets and out-of-range counts', () => {
  assert.throws(() => parseDevErrorArg('unknown:2'), /Unknown target/);
  assert.throws(() => parseDevErrorArg('sites:-1'), /Invalid line count/);
  assert.throws(() => parseDevErrorArg('sites:abc'), /Invalid line count/);
  assert.throws(() => parseDevErrorArg(`sites:${MAX_DEV_ERROR_LINES + 1}`), /exceeds max/);
});

test('generateErrorText produces exact line count of compact ASCII lines', () => {
  assert.equal(generateErrorText(0), '');

  let seed = 1;
  const deterministic = () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  const text = generateErrorText(5, deterministic);
  const lines = text.split('\n');
  assert.equal(lines.length, 5);
  for (const line of lines) {
    assert.ok(line.length >= 20 && line.length <= 46, `unexpected line length: "${line}"`);
    assert.match(line, /^[\x20-\x7E]+$/);
  }
});
