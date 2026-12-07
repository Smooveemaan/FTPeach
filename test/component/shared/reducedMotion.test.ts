import { afterEach, describe, expect, test, vi } from 'vitest';

import { prefersReducedMotion } from '../../../src/shared/reducedMotion.ts';

function stubReducedMotion(matches: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' && matches,
    })),
  );
}

describe('prefersReducedMotion', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  test('reflects the system media query by default', () => {
    stubReducedMotion(true);
    expect(prefersReducedMotion()).toBe(true);

    stubReducedMotion(false);
    expect(prefersReducedMotion()).toBe(false);
  });

  test('ignores reduced motion in dev when VITE_FTPEACH_FORCE_MOTION is enabled', () => {
    stubReducedMotion(true);
    vi.stubEnv('VITE_FTPEACH_FORCE_MOTION', '1');
    expect(prefersReducedMotion()).toBe(false);
  });
});
