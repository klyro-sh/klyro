import { act, fireEvent } from "@testing-library/react";
import { flushSync } from "react-dom";

/** One option of a dropdown, as a test reads it. */
export interface ShownOption {
  value: string;
  label: string;
  disabled: boolean;
}

/** The button a `Select` renders. The tests know nothing else of how a dropdown is built: that is in this file. */
function dropdown(element: Element): HTMLButtonElement {
  if (!(element instanceof HTMLButtonElement) || !element.matches(".k-select")) throw new Error(`not a dropdown: ${element.outerHTML.slice(0, 200)}`);
  return element;
}

/** The options' elements, which stay in the page while the list is closed. */
const items = (select: HTMLButtonElement): HTMLElement[] => [...(select.parentElement?.querySelectorAll<HTMLElement>(".k-select-option") ?? [])];

/** The value of the chosen option. */
export const chosen = (select: Element): string => dropdown(select).value;

/** Each option, in order. */
export const optionsOf = (select: Element): ShownOption[] =>
  items(dropdown(select)).map((o) => ({ value: o.dataset.value ?? "", label: o.textContent ?? "", disabled: o.getAttribute("aria-disabled") === "true" }));

/**
 * Picks the option with `value`, as the owner would: a click on the field, then one on the option. It wraps its own
 * events, so it needs no `act`; a test that must wait does so after it. Throws where the owner could not pick
 * it. The option that is chosen already changes nothing.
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
  // At once, also for a test that calls this inside an `act` of its own: the option is pressed in an open list.
  if (element.getAttribute("aria-expanded") !== "true") flushSync(() => void fireEvent.click(element));
  const item = items(element).find((o) => o.dataset.value === value);
  if (item === undefined || element.getAttribute("aria-expanded") !== "true") throw cannot("the list does not open");
  fireEvent.click(item);
}

/** Gives a field of any kind `value`: picks it in a dropdown, types it in any other. */
export function fill(field: HTMLElement, value: string): void {
  if (field.matches(".k-select")) choose(field, value);
  else fireEvent.change(field, { target: { value } });
}
