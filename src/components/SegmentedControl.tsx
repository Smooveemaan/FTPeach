import { useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent } from 'react';
import { getInterfaceScale } from '../platform/interfaceScale.ts';
import { cancelElementAnimation } from '../shared/motion.ts';
import { prefersReducedMotion } from '../shared/reducedMotion.ts';

export interface SegmentedOption<Value extends string> {
  value: Value;
  label: string;
}

interface SegmentedControlProps<Value extends string> {
  value: Value;
  onChange: (value: Value) => unknown;
  options: readonly SegmentedOption<Value>[];
  labelledBy?: string;
}

export default function SegmentedControl<Value extends string>({
  value,
  onChange,
  options,
  labelledBy,
}: SegmentedControlProps<Value>) {
  const groupRef = useRef<HTMLDivElement | null>(null);
  const sliderRef = useRef<HTMLSpanElement | null>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = Math.max(
    0,
    options.findIndex((opt) => opt.value === value),
  );
  const prevIndexRef = useRef(selectedIndex);

  useLayoutEffect(() => {
    const prevIndex = prevIndexRef.current;
    prevIndexRef.current = selectedIndex;
    const group = groupRef.current;
    const slider = sliderRef.current;
    if (!group || !slider || prevIndex === selectedIndex) return;
    if (prefersReducedMotion() || typeof slider.animate !== 'function') return;

    const prevBtn = buttonRefs.current[prevIndex];
    const nextBtn = buttonRefs.current[selectedIndex];
    if (!prevBtn || !nextBtn) return;

    const scale = getInterfaceScale();
    const groupRect = group.getBoundingClientRect();
    const prevRect = prevBtn.getBoundingClientRect();
    const nextRect = nextBtn.getBoundingClientRect();
    if (Math.abs(prevRect.top - nextRect.top) > 2) return;

    const fromLeft = (prevRect.left - groupRect.left) / scale;
    const fromWidth = prevRect.width / scale;
    const toLeft = (nextRect.left - groupRect.left) / scale;
    const toWidth = nextRect.width / scale;
    if (fromWidth <= 0 || toWidth <= 0) return;

    cancelElementAnimation(slider);
    group.classList.add('is-sliding');
    const animation = slider.animate(
      [
        { left: `${fromLeft}px`, width: `${fromWidth}px` },
        { left: `${toLeft}px`, width: `${toWidth}px` },
      ],
      { duration: 120, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
    const cleanup = () => {
      group.classList.remove('is-sliding');
    };
    animation.addEventListener('finish', cleanup, { once: true });
    animation.addEventListener('cancel', cleanup, { once: true });
    return () => {
      animation.cancel();
      group.classList.remove('is-sliding');
    };
  }, [selectedIndex]);

  const handleKeyDown = (index: number) => (event: KeyboardEvent<HTMLButtonElement>) => {
    if (options.length === 0) return;
    const rtl = document.documentElement.dir === 'rtl';
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      const forward = (event.key === 'ArrowRight') !== rtl;
      nextIndex = forward
        ? (index + 1) % options.length
        : (index - 1 + options.length) % options.length;
    } else if (event.key === 'ArrowDown') {
      nextIndex = (index + 1) % options.length;
    } else if (event.key === 'ArrowUp') {
      nextIndex = (index - 1 + options.length) % options.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = options.length - 1;
    }
    if (nextIndex === null) return;
    const nextOption = options[nextIndex];
    if (!nextOption) return;
    event.preventDefault();
    if (nextOption.value !== value) onChange(nextOption.value);
    buttonRefs.current[nextIndex]?.focus();
  };

  return (
    <div
      ref={groupRef}
      className="btn-group settings-segmented"
      role="radiogroup"
      aria-labelledby={labelledBy}
    >
      <span ref={sliderRef} className="settings-segmented-slider" aria-hidden="true" />
      {options.map((opt, index) => (
        <button
          key={opt.value}
          ref={(el) => {
            buttonRefs.current[index] = el;
          }}
          type="button"
          role="radio"
          tabIndex={index === selectedIndex ? 0 : -1}
          aria-label={opt.label}
          aria-checked={value === opt.value}
          className={value === opt.value ? 'btn active' : 'btn'}
          onClick={() => onChange(opt.value)}
          onKeyDown={handleKeyDown(index)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}
