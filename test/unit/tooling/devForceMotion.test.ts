import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'vite';
import {
  devForceMotionPlugin,
  disableReducedMotionCss,
  isForceMotionEnabled,
} from '../../../vite.config.ts';

test('isForceMotionEnabled accepts 1 and true and rejects other values', () => {
  assert.equal(isForceMotionEnabled({}), false);
  assert.equal(isForceMotionEnabled({ FTPEACH_FORCE_MOTION: '0' }), false);
  assert.equal(isForceMotionEnabled({ FTPEACH_FORCE_MOTION: 'false' }), false);
  assert.equal(isForceMotionEnabled({ FTPEACH_FORCE_MOTION: '1' }), true);
  assert.equal(isForceMotionEnabled({ FTPEACH_FORCE_MOTION: ' true ' }), true);
  assert.equal(isForceMotionEnabled({ FTPEACH_FORCE_MOTION: 'TRUE' }), true);
});

test('disableReducedMotionCss neutralizes prefers-reduced-motion queries', () => {
  const input = [
    '@media (prefers-reduced-motion: reduce) { .a { transition: none; } }',
    '@media screen and ( prefers-reduced-motion : reduce ) { .b { animation: none; } }',
    '@media (prefers-color-scheme: dark) { .c { color: white; } }',
  ].join('\n');

  const output = disableReducedMotionCss(input);
  assert.doesNotMatch(output, /prefers-reduced-motion/i);
  assert.match(output, /@media \(max-width: 0px\) and \(min-width: 1px\)/);
  assert.match(output, /@media screen and \(max-width: 0px\) and \(min-width: 1px\)/);
  assert.match(output, /@media \(prefers-color-scheme: dark\)/);
});

test('devForceMotionPlugin strips reduced-motion CSS and enables JS flag in Vite serve', async () => {
  const forced = await createServer({
    configFile: false,
    plugins: [devForceMotionPlugin(true)],
    server: { middlewareMode: true, watch: null },
    appType: 'custom',
    logLevel: 'silent',
  });
  try {
    const css = await forced.transformRequest('/src/styles/theme.css');
    assert.ok(css, 'expected transformed theme.css');
    assert.doesNotMatch(css.code, /prefers-reduced-motion:\s*reduce/i);
    assert.match(css.code, /\(max-width:\s*0px\) and \(min-width:\s*1px\)/);

    const js = await forced.transformRequest('/src/shared/reducedMotion.ts');
    assert.ok(js, 'expected transformed reducedMotion.ts');
    assert.match(js.code, /"VITE_FTPEACH_FORCE_MOTION":\s*"1"/);
  } finally {
    await forced.close();
  }

  const normal = await createServer({
    configFile: false,
    plugins: [devForceMotionPlugin(false)],
    server: { middlewareMode: true, watch: null },
    appType: 'custom',
    logLevel: 'silent',
  });
  try {
    const css = await normal.transformRequest('/src/styles/theme.css');
    assert.ok(css, 'expected transformed theme.css');
    assert.match(css.code, /prefers-reduced-motion:\s*reduce/i);

    const js = await normal.transformRequest('/src/shared/reducedMotion.ts');
    assert.ok(js, 'expected transformed reducedMotion.ts');
    assert.match(js.code, /"VITE_FTPEACH_FORCE_MOTION":\s*""/);
  } finally {
    await normal.close();
  }
});
