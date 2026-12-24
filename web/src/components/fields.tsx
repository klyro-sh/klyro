import { type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes, useId } from "react";
import { classes } from "./classes";

interface FieldText {
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
}

/** The ids a control's aria-describedby lists: its hint, then its error. */
function describedBy(id: string, hint: string | undefined, error: string | undefined): string | undefined {
  const ids = [hint !== undefined && `${id}-hint`, error !== undefined && `${id}-error`].filter((s): s is string => typeof s === "string");
  return ids.length > 0 ? ids.join(" ") : undefined;
}

/** The hint and error lines under a control, with the ids describedBy names. */
function FieldNotes({ id, hint, error }: { id: string; hint: string | undefined; error: string | undefined }) {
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

interface TextFieldText extends FieldText {
  /** Leaves the label to a screen reader, where the placeholder says the same. */
  labelHidden?: boolean | undefined;
}

export type TextFieldProps =
  | (TextFieldText & Omit<InputHTMLAttributes<HTMLInputElement>, "id"> & { multiline?: false | undefined })
  | (TextFieldText & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "id"> & { multiline: true });

/** A labelled text input, or a textarea with `multiline`. Its id comes from useId. */
export function TextField(props: TextFieldProps) {
  const id = useId();
  const { label, labelHidden, hint, error, className } = props;
  const wiring = {
    id,
    className: "k-input",
    "aria-describedby": describedBy(id, hint, error),
    "aria-invalid": error !== undefined ? ("true" as const) : undefined,
  };
  let control: ReactNode;
  if (props.multiline === true) {
    const { label: _label, hint: _hint, error: _error, className: _className, multiline: _multiline, labelHidden: _labelHidden, ...rest } = props;
    control = <textarea {...rest} {...wiring} />;
  } else {
    const { label: _label, hint: _hint, error: _error, className: _className, multiline: _multiline, labelHidden: _labelHidden, ...rest } = props;
    control = <input {...rest} {...wiring} />;
  }
  return (
    <div className={classes("k-field", className)}>
      <label className={labelHidden === true ? "k-sr-only" : "k-label"} htmlFor={id}>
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

/** A labelled native select over a fixed list of options. */
export function Select({ label, hint, error, options, value, onChange, disabled, name, className }: SelectProps) {
  const id = useId();
  return (
    <div className={classes("k-field", className)}>
      <label className="k-label" htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        className="k-input"
        value={value}
        disabled={disabled}
        name={name}
        aria-describedby={describedBy(id, hint, error)}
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

export interface CheckboxProps {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  hint?: string | undefined;
  disabled?: boolean | undefined;
  name?: string | undefined;
  className?: string | undefined;
}

function CheckControl({ label, checked, onChange, hint, disabled, name, className, toggle }: CheckboxProps & { toggle: boolean }) {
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
          aria-describedby={describedBy(id, hint, undefined)}
          onChange={(e) => onChange(e.target.checked)}
        />
        {label}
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
export function Toggle(props: CheckboxProps) {
  return <CheckControl {...props} toggle />;
}
