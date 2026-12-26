import { act, fireEvent } from "@testing-library/react";

/** One option of a dropdown, as a test reads it. */
export interface ShownOption {
  value: string;
  label: string;
  disabled: boolean;
}

/** The element a `Select` renders. The tests know nothing else of how a dropdown is built: that is in this file. */
function dropdown(element: Element): HTMLSelectElement {
  if (!(element instanceof HTMLSelectElement)) throw new Error(`not a dropdown: ${element.outerHTML.slice(0, 200)}`);
  return element;
}

/** The value of the chosen option. */
export const chosen = (select: Element): string => dropdown(select).value;

/** Each option, in order. */
export const optionsOf = (select: Element): ShownOption[] =>
  [...dropdown(select).options].map((o) => ({ value: o.value, label: o.textContent ?? "", disabled: o.disabled }));

/**
 * Picks the option with `value`, as the owner would. It wraps its own events, so it never stands inside `act`; a test
 * that must wait does so after it. Throws where the owner could not pick it. The option that is chosen already changes nothing.
 */
export function choose(select: Element, value: string): void {
  const element = dropdown(select);
  const options = optionsOf(element);
  const wanted = options.find((o) => o.value === value);
  const cannot = (why: string) => new Error(`cannot choose "${value}": ${why}; the options are ${options.map((o) => `"${o.value}"${o.disabled ? " (disabled)" : ""}`).join(", ")}`);
  if (wanted === undefined) throw cannot("no option has that value");
  if (element.disabled) throw cannot("the dropdown is disabled");
  if (wanted.disabled) throw cannot("that option is disabled");
  act(() => element.focus());
  if (value !== chosen(element)) fireEvent.change(element, { target: { value } });
}

/** Gives a field of any kind `value`: picks it in a dropdown, types it in any other. */
export function fill(field: HTMLElement, value: string): void {
  if (field.matches(".k-select")) choose(field, value);
  else fireEvent.change(field, { target: { value } });
}
