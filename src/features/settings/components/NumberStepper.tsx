import { useTranslation } from 'react-i18next';
import Icon from '../../../components/Icon.tsx';

interface NumberStepperProps {
  id?: string;
  value: string;
  onChange: (value: string) => unknown;
  min?: number;
  max?: number;
  /** First allowed positive value when 0 is valid but small positive values are not. */
  minPositive?: number;
  step?: number;
  placeholder?: string;
  invalid?: boolean;
}

export default function NumberStepper({
  id,
  value,
  onChange,
  min,
  max,
  minPositive,
  step = 1,
  placeholder,
  invalid,
}: NumberStepperProps) {
  const { t } = useTranslation();
  const compact = max !== undefined && max <= 9999;
  const bump = (delta: number) => {
    let next = (Number(value) || 0) + delta;
    if (minPositive !== undefined && next > 0 && next < minPositive) {
      next = delta > 0 ? minPositive : (min ?? 0);
    }
    const clamped = Math.min(max ?? Infinity, Math.max(min ?? -Infinity, next));
    onChange(String(clamped));
  };
  return (
    <span className={`number-stepper${compact ? ' is-compact' : ''}`}>
      <input
        id={id}
        type="number"
        autoComplete="off"
        min={min}
        max={max}
        placeholder={placeholder}
        value={value}
        aria-invalid={invalid || undefined}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={
          minPositive !== undefined
            ? (e) => {
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  bump(step);
                } else if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  bump(-step);
                }
              }
            : undefined
        }
      />
      <span className="number-stepper-btns">
        <button
          type="button"
          tabIndex={-1}
          aria-label={t('common.increase')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => bump(step)}
        >
          <Icon name="chevronUp" size={10} />
        </button>
        <button
          type="button"
          tabIndex={-1}
          aria-label={t('common.decrease')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => bump(-step)}
        >
          <Icon name="chevronDown" size={10} />
        </button>
      </span>
    </span>
  );
}
