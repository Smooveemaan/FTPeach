interface SegmentedOption<Value extends string> {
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
  return (
    <div className="btn-group settings-segmented" role="radiogroup" aria-labelledby={labelledBy}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="radio"
          aria-label={opt.label}
          aria-checked={value === opt.value}
          className={value === opt.value ? 'btn active' : 'btn'}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}
