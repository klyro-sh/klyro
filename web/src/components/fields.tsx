import { type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes, useId } from "react";
import { classes } from "./classes";

/** What a field takes when the page says something about it outside the field. */
export interface FieldContext {
  /** Leaves the label to a screen reader, where the page shows the same words beside the control. */
  labelHidden?: boolean | undefined;
  /** The ids of further descriptions, separated by spaces: aria-describedby lists them before the field's own hint and error. */
  describedBy?: string | undefined;
}

interface FieldText extends FieldContext {
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
}

/** The ids a control's aria-describedby lists: further descriptions, its hint, then its error. */
export function describedByIds(id: string, { describedBy, hint, error }: Pick<FieldText, "describedBy" | "hint" | "error">): string | undefined {
  const ids = [describedBy, hint !== undefined && `${id}-hint`, error !== undefined && `${id}-error`].filter((s): s is string => typeof s === "string" && s !== "");
  return ids.length > 0 ? ids.join(" ") : undefined;
}

export const labelClass = (hidden: boolean | undefined) => (hidden === true ? "k-sr-only" : "k-label");

/** The hint and error lines under a control, with the ids describedBy names. */
export function FieldNotes({ id, hint, error }: { id: string; hint: string | undefined; error: string | undefined }) {
  return (
    <>
      {hint !== undefined && (
        <span id={`${id}-hint`} className="k-hint">
          {hint}
        </span>
      )}
      {error !== undefined && (
        <span id={`${id}-error`} className="k-error">
          {error}
        </span>
      )}
    </>
  );
}

export type TextFieldProps =
  | (FieldText & Omit<InputHTMLAttributes<HTMLInputElement>, "id"> & { multiline?: false | undefined })
  | (FieldText & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "id"> & { multiline: true });

/** A labelled text input, or a textarea with `multiline`. Its id comes from useId. */
export function TextField(props: TextFieldProps) {
  const id = useId();
  const { label, labelHidden, describedBy, hint, error, className } = props;
  const wiring = {
    id,
    className: "k-input",
    "aria-describedby": describedByIds(id, { describedBy, hint, error }),
    "aria-invalid": error !== undefined ? ("true" as const) : undefined,
  };
  let control: ReactNode;
  if (props.multiline === true) {
    const { label: _label, hint: _hint, error: _error, className: _className, multiline: _multiline, labelHidden: _labelHidden, describedBy: _describedBy, ...rest } = props;
    control = <textarea {...rest} {...wiring} />;
  } else {
    const { label: _label, hint: _hint, error: _error, className: _className, multiline: _multiline, labelHidden: _labelHidden, describedBy: _describedBy, ...rest } = props;
    control = <input {...rest} {...wiring} />;
  }
  return (
    <div className={classes("k-field", className)}>
      <label className={labelClass(labelHidden)} htmlFor={id}>
        {label}
      </label>
      {control}
      <FieldNotes id={id} hint={hint} error={error} />
    </div>
  );
}

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean | undefined;
}

export interface SelectProps extends FieldText {
  options: readonly SelectOption[];
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean | undefined;
  name?: string | undefined;
  className?: string | undefined;
}

/** A labelled native select over a fixed list of options. Code and tests outside this file find it by its class `k-select`, which has no style. */
export function Select({ label, labelHidden, describedBy, hint, error, options, value, onChange, disabled, name, className }: SelectProps) {
  const id = useId();
  return (
    <div className={classes("k-field", className)}>
      <label className={labelClass(labelHidden)} htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        className="k-input k-select"
        value={value}
        disabled={disabled}
        name={name}
        aria-describedby={describedByIds(id, { describedBy, hint, error })}
        aria-invalid={error !== undefined ? "true" : undefined}
        onChange={(e) => onChange(e.target.value)}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </option>
        ))}
      </select>
      <FieldNotes id={id} hint={hint} error={error} />
    </div>
  );
}

export interface CheckboxProps extends Pick<FieldContext, "labelHidden"> {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  hint?: string | undefined;
  disabled?: boolean | undefined;
  name?: string | undefined;
  className?: string | undefined;
}

export type ToggleProps = CheckboxProps & FieldContext;

function CheckControl({ label, labelHidden, describedBy, checked, onChange, hint, disabled, name, className, toggle }: ToggleProps & { toggle: boolean }) {
  const id = useId();
  return (
    <div className={classes("k-field", className)}>
      <label className="k-label" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          role={toggle ? "switch" : undefined}
          className={toggle ? "k-toggle" : "k-checkbox"}
          checked={checked}
          disabled={disabled}
          name={name}
          aria-describedby={describedByIds(id, { describedBy, hint })}
          onChange={(e) => onChange(e.target.checked)}
        />
        {/* Only the text: the control stands inside the label. */}
        {labelHidden === true ? <span className={labelClass(labelHidden)}>{label}</span> : label}
      </label>
      <FieldNotes id={id} hint={hint} error={undefined} />
    </div>
  );
}

/** A labelled native checkbox. */
export function Checkbox(props: CheckboxProps) {
  return <CheckControl {...props} toggle={false} />;
}

/** A labelled native checkbox drawn as a switch, with role="switch". */
export function Toggle(props: ToggleProps) {
  return <CheckControl {...props} toggle />;
}
