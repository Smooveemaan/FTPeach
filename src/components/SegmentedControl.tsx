import { useRef } from 'react';
import type { KeyboardEvent } from 'react';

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
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = Math.max(
    0,
    options.findIndex((opt) => opt.value === value),
  );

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
    <div className="btn-group settings-segmented" role="radiogroup" aria-labelledby={labelledBy}>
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
