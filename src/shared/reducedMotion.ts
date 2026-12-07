export function prefersReducedMotion(): boolean {
  if (import.meta.env.DEV && import.meta.env.VITE_FTPEACH_FORCE_MOTION === '1') {
    return false;
  }
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}
