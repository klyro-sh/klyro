import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { safeText } from "../../../src/text";
import { Button } from "./button";
import { classes } from "./classes";
import { type FieldContext, labelClass, TextField } from "./fields";
import { Select, type SelectOption } from "./select";

/** `labelHidden` and `describedBy` are about the group; the add field keeps its label. */
export interface ListFieldProps extends FieldContext {
  label: string;
  items: readonly string[];
  onChange: (items: string[]) => void;
  /** The error text for a new item, or undefined when it is fine. Not called for an empty or repeated item. */
  validate?: ((item: string) => string | undefined) | undefined;
  /** With choices, the add control is a Select over the choices not yet in the list. */
  choices?: readonly SelectOption[] | undefined;
  /** An error for the whole list, such as the server's refusal; shown on the add field. */
  error?: string | undefined;
  hint?: string | undefined;
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
  /** The text in the add field, for a form that takes what was typed and not added yet; the field keeps its own when left out. */
  draft?: string | undefined;
  onDraft?: ((draft: string) => void) | undefined;
}

/**
 * Where focus goes once the parent applies this component's own change: `from` is the list
 * it changed, `expected` the list it asked for. Any other new list drops the request.
 * With no index, focus goes to the last Remove button.
 */
type PendingFocus = { index: number | undefined; from: readonly string[]; expected: readonly string[] };

const sameItems = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((item, i) => item === b[i]);

/**
 * Edits a list of strings: a Remove button per item and an add field with an Add button.
 * Each new item is trimmed and checked (empty, repeated, then `validate`) before onChange.
 */
export function ListField({ label, labelHidden, describedBy, items, onChange, validate, choices, error, hint, placeholder, disabled, className, draft: givenDraft, onDraft }: ListFieldProps) {
  const labelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const pending = useRef<PendingFocus | null>(null);
  const [ownDraft, setOwnDraft] = useState("");
  const draft = givenDraft ?? ownDraft;
  const setDraft = (text: string) => {
    setOwnDraft(text);
    onDraft?.(text);
  };
  const [ownError, setOwnError] = useState<string | undefined>(undefined);
  // `n` changes with every message, so the status text remounts and a repeat is announced again.
  const [status, setStatusState] = useState({ text: "", n: 0 });
  const setStatus = (text: string) => setStatusState((s) => ({ text, n: s.n + 1 }));

  const shown = (item: string): string => choices?.find((c) => c.value === item)?.label ?? safeText(item);
  const remaining = choices?.filter((c) => !items.includes(c.value));
  const addDisabled = disabled === true || (remaining !== undefined && remaining.length === 0);

  useEffect(() => {
    const target = pending.current;
    const root = rootRef.current;
    if (target === null || root === null || target.from === items) return;
    pending.current = null;
    // A parent that refused or changed the list another way moves no focus; nor does one
    // that applies it once focus has gone elsewhere: only while it is here, or fell to body.
    if (!sameItems(items, target.expected)) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && !root.contains(active)) return;
    const removes = [...root.querySelectorAll<HTMLButtonElement>(".k-list-item button")];
    const at = target.index !== undefined ? removes[target.index] : undefined;
    const next = at ?? removes[removes.length - 1] ?? root.querySelector<HTMLElement>(".k-list-add input, .k-list-add .k-select");
    next?.focus();
  }, [items]);

  const refuse = (message: string) => {
    setOwnError(message);
    setStatus(message);
  };

  const add = () => {
    const trimmed = draft.trim();
    if (trimmed === "") return refuse(choices !== undefined ? "Choose an item." : "Enter an item.");
    if (items.includes(trimmed)) return refuse(`${shown(trimmed)} is already in the list.`);
    const refused = validate?.(trimmed);
    if (refused !== undefined) return refuse(refused);
    const next = [...items, trimmed];
    // An add moves no focus, so it drops any request an earlier, unapplied Remove left.
    pending.current = null;
    if (choices !== undefined && choices.every((c) => next.includes(c.value))) pending.current = { index: undefined, from: items, expected: next };
    onChange(next);
    setDraft("");
    setOwnError(undefined);
    setStatus(`Added ${shown(trimmed)}.`);
  };

  const remove = (index: number) => {
    const item = items[index];
    if (item === undefined) return;
    const next = items.filter((_, i) => i !== index);
    pending.current = { index, from: items, expected: next };
    onChange(next);
    setStatus(`Removed ${shown(item)}.`);
  };

  const edit = (value: string) => {
    setDraft(value);
    setOwnError(undefined);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    add();
  };

  const addLabel = `Add to ${label}`;
  const fieldError = ownError ?? error;
  return (
    <div ref={rootRef} className={classes("k-field", className)} role="group" aria-labelledby={labelId} aria-describedby={describedBy}>
      <span id={labelId} className={labelClass(labelHidden)}>
        {label}
      </span>
      {items.length > 0 ? (
        <ul className="k-list" aria-labelledby={labelId}>
          {items.map((item, i) => (
            <li key={`${i}:${item}`} className="k-list-item">
              <span className="k-list-text">{shown(item)}</span>
              <Button variant="secondary" size="sm" aria-label={`Remove ${shown(item)}`} disabled={disabled} onClick={() => remove(i)}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="k-list-empty">No items.</p>
      )}
      <div className="k-list-add">
        {remaining !== undefined ? (
          <Select
            label={addLabel}
            options={[{ value: "", label: "Choose…" }, ...remaining]}
            value={draft}
            onChange={edit}
            hint={hint}
            error={fieldError}
            disabled={addDisabled}
          />
        ) : (
          <TextField
            label={addLabel}
            value={draft}
            placeholder={placeholder}
            hint={hint}
            error={fieldError}
            disabled={disabled}
            onChange={(e) => edit(e.target.value)}
            onKeyDown={onKeyDown}
          />
        )}
        <Button disabled={addDisabled} onClick={add}>
          Add
        </Button>
      </div>
      <span className="k-sr-only" role="status">
        <span key={status.n}>{status.text}</span>
      </span>
    </div>
  );
}
