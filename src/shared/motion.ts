import { prefersReducedMotion } from './reducedMotion.ts';

const FLIP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const REVEAL_EASING = 'cubic-bezier(0.16, 1, 0.3, 1)';

const activeAnimations = new WeakMap<HTMLElement, Animation>();

function track(
  element: HTMLElement,
  animation: Animation,
  cleanup?: (finished: boolean) => void,
): Animation {
  activeAnimations.set(element, animation);
  const settle = (finished: boolean) => {
    if (activeAnimations.get(element) === animation) activeAnimations.delete(element);
    cleanup?.(finished);
  };
  animation.addEventListener('finish', () => settle(true), { once: true });
  animation.addEventListener('cancel', () => settle(false), { once: true });
  return animation;
}

export function cancelElementAnimation(element: HTMLElement | null | undefined): void {
  if (!element) return;
  const current = activeAnimations.get(element);
  if (!current) return;
  activeAnimations.delete(element);
  current.cancel();
}

export function animateFlipOffset(
  element: HTMLElement | null | undefined,
  axis: 'x' | 'y',
  deltaPx: number,
  duration = 140,
): void {
  if (!element || Math.abs(deltaPx) < 1 || prefersReducedMotion()) return;
  if (typeof element.animate !== 'function') return;
  cancelElementAnimation(element);
  const from = axis === 'x' ? `translateX(${deltaPx}px)` : `translateY(${deltaPx}px)`;
  const to = axis === 'x' ? 'translateX(0)' : 'translateY(0)';
  const animation = element.animate([{ transform: from }, { transform: to }], {
    duration,
    easing: FLIP_EASING,
  });
  track(element, animation);
}

export function animateHeightReveal(element: HTMLElement | null | undefined, duration = 150): void {
  if (!element || prefersReducedMotion()) return;
  if (typeof element.animate !== 'function') return;
  cancelElementAnimation(element);
  const height = element.scrollHeight;
  if (height <= 0) return;
  const prevOverflow = element.style.overflow;
  element.style.overflow = 'clip';
  const animation = element.animate(
    [
      { height: '0px', opacity: 0 },
      { height: `${height}px`, opacity: 1 },
    ],
    {
      duration,
      easing: FLIP_EASING,
    },
  );
  track(element, animation, () => {
    element.style.overflow = prevOverflow;
  });
}

export function animateDockReveal(element: HTMLElement | null | undefined, duration = 160): void {
  if (!element || prefersReducedMotion()) return;
  if (typeof element.animate !== 'function') return;
  cancelElementAnimation(element);
  const animation = element.animate(
    [{ clipPath: 'inset(100% 0 0 0)' }, { clipPath: 'inset(0 0 0 0)' }],
    {
      duration,
      easing: REVEAL_EASING,
    },
  );
  track(element, animation);
}

export function animateDockSlide(
  element: HTMLElement | null | undefined,
  direction: 'in' | 'out',
  options: { duration?: number; onFinish?: () => void } = {},
): void {
  const { duration = 160, onFinish } = options;
  if (!element || prefersReducedMotion() || typeof element.animate !== 'function') {
    if (direction === 'out') onFinish?.();
    return;
  }

  if (direction === 'in') {
    const startHeight = activeAnimations.has(element) ? element.getBoundingClientRect().height : 0;
    cancelElementAnimation(element);
    const endHeight = element.getBoundingClientRect().height;
    if (endHeight <= 0 || Math.abs(endHeight - startHeight) < 1) return;
    const animation = element.animate(
      [
        {
          flexBasis: `${startHeight}px`,
          height: `${startHeight}px`,
          minHeight: '0px',
          flexShrink: 0,
        },
        {
          flexBasis: `${endHeight}px`,
          height: `${endHeight}px`,
          minHeight: '0px',
          flexShrink: 0,
        },
      ],
      { duration, easing: REVEAL_EASING },
    );
    track(element, animation, (finished) => {
      if (finished) onFinish?.();
    });
    return;
  }

  const startHeight = element.getBoundingClientRect().height;
  cancelElementAnimation(element);
  if (startHeight <= 0) {
    onFinish?.();
    return;
  }
  const prevPointerEvents = element.style.pointerEvents;
  element.style.pointerEvents = 'none';
  const animation = element.animate(
    [
      {
        flexBasis: `${startHeight}px`,
        height: `${startHeight}px`,
        minHeight: '0px',
        flexShrink: 0,
      },
      { flexBasis: '0px', height: '0px', minHeight: '0px', flexShrink: 0 },
    ],
    { duration, easing: REVEAL_EASING, fill: 'forwards' },
  );
  track(element, animation, (finished) => {
    element.style.pointerEvents = prevPointerEvents;
    if (finished) onFinish?.();
  });
}

export function animateIconSpin(element: Element | null | undefined, duration = 300): void {
  if (!element || prefersReducedMotion() || typeof element.animate !== 'function') return;
  const target = element as HTMLElement;
  cancelElementAnimation(target);
  const animation = target.animate(
    [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }],
    { duration, easing: FLIP_EASING },
  );
  track(target, animation);
}

export function animateRowCollapse(
  element: HTMLElement | null | undefined,
  duration = 130,
  onFinish?: () => void,
  options: { fade?: boolean } = {},
): void {
  const { fade = true } = options;
  if (!element || prefersReducedMotion() || typeof element.animate !== 'function') {
    onFinish?.();
    return;
  }
  const height = element.getBoundingClientRect().height;
  cancelElementAnimation(element);
  if (height <= 0) {
    onFinish?.();
    return;
  }
  const prevOverflow = element.style.overflow;
  const prevPointerEvents = element.style.pointerEvents;
  const marginBottom = getComputedStyle(element).marginBottom || '0px';
  element.style.overflow = 'hidden';
  element.style.pointerEvents = 'none';
  const from: Keyframe = { height: `${height}px`, minHeight: '0px', marginBottom };
  const to: Keyframe = { height: '0px', minHeight: '0px', marginBottom: '0px' };
  if (fade) {
    from.opacity = 1;
    to.opacity = 0;
  }
  const animation = element.animate([from, to], {
    duration,
    easing: REVEAL_EASING,
    fill: 'forwards',
  });
  track(element, animation, (finished) => {
    element.style.overflow = prevOverflow;
    element.style.pointerEvents = prevPointerEvents;
    if (finished) onFinish?.();
  });
}

export function animateRowHighlight(element: HTMLElement | null | undefined, duration = 500): void {
  if (!element || prefersReducedMotion() || typeof element.animate !== 'function') return;
  cancelElementAnimation(element);
  const animation = element.animate(
    [{ backgroundColor: 'var(--accent-primary-dim)' }, { backgroundColor: 'transparent' }],
    { duration, easing: 'ease-out' },
  );
  track(element, animation);
}
