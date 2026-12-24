import { type InputHTMLAttributes, useId, useState } from "react";
import { Button } from "./button";
import { classes } from "./classes";
import { describedByIds, type FieldContext, FieldNotes, labelClass } from "./fields";

export interface NumberFieldProps extends FieldContext, Omit<InputHTMLAttributes<HTMLInputElement>, "id" | "type" | "step" | "min" | "max" | "value" | "onChange" | "aria-describedby" | "aria-invalid"> {
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
  /** The text of the field, which may be empty or no number while the owner types. */
  value: string;
  onChange: (value: string) => void;
  min?: number | undefined;
  max?: number | undefined;
}

/** What a press on minus (-1) or plus (1) makes of `value`: the next number, or the nearest end from outside the range. */
function stepped(value: number, by: -1 | 1, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value + by;
}

/**
 * A labelled field for a whole number, between a minus and a plus button. A press changes the value by 1 through
 * `onChange`, keeps the focus and announces the new value; typing announces nothing.
 */
export function NumberField({ label, labelHidden, describedBy, hint, error, value, onChange, min = -Infinity, max = Infinity, disabled, className, ...rest }: NumberFieldProps) {
  const id = useId();
  // `n` changes with every press, so the status text remounts and a repeat is announced again.
  const [said, setSaid] = useState({ text: "", n: 0 });
  const text = value.trim();
  const number = /^-?\d+$/.test(text) ? Number(text) : undefined;
  const button = (by: -1 | 1) => {
    const end = number === (by === 1 ? max : min);
    return (
      <Button
        variant="secondary"
        aria-label={`${by === 1 ? "Increase" : "Decrease"} ${label}`}
        disabled={disabled === true || number === undefined}
        // Not `disabled`: a button that turns off under the owner's finger would lose the focus.
        aria-disabled={end ? "true" : undefined}
        onClick={() => {
          if (end || number === undefined) return;
          const next = String(stepped(number, by, min, max));
          onChange(next);
          setSaid(({ n }) => ({ text: next, n: n + 1 }));
        }}
      >
        <span aria-hidden="true">{by === 1 ? "+" : "−"}</span>
      </Button>
    );
  };
  return (
    <div className={classes("k-field", className)}>
      <label className={labelClass(labelHidden)} htmlFor={id}>
        {label}
      </label>
      <div className="k-number">
        {button(-1)}
        <input
          {...rest}
          id={id}
          type="number"
          className="k-input"
          min={Number.isFinite(min) ? min : undefined}
          max={Number.isFinite(max) ? max : undefined}
          value={value}
          disabled={disabled}
          aria-describedby={describedByIds(id, { describedBy, hint, error })}
          aria-invalid={error !== undefined ? "true" : undefined}
          onChange={(e) => {
            setSaid(({ n }) => ({ text: "", n }));
            onChange(e.target.value);
          }}
        />
        {button(1)}
      </div>
      <FieldNotes id={id} hint={hint} error={error} />
      <span className="k-sr-only" role="status">
        <span key={said.n}>{said.text}</span>
      </span>
    </div>
  );
}
