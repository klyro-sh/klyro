import { fireEvent, within } from "@testing-library/react";
import { expect } from "vitest";
import { type SettingHelp, settingHelp } from "../../../../src/web/shared-settings-help";
import { choose } from "../../test-select";
import { SHOWN_ONLY } from "./areas";
import { settingLabel } from "./SettingRow";

export const CHANGED = "Changed from the default.";

/** What a row says of when a change applies, by the catalogue's word for it. */
export const APPLIES = {
  now: "Takes effect at once.",
  "next-session": "Applies to sessions started after the change.",
  restart: "Applies after klyro inbox serve restarts.",
  "remote-setup": "Applies the next time remote access is set up.",
} as const satisfies Record<SettingHelp["takesEffect"], string>;

/** Gives a field of any kind `value`: picks it in a dropdown, types it in any other. */
export function fill(field: HTMLElement, value: string): void {
  if (field.matches(".k-select")) choose(field, value);
  else fireEvent.change(field, { target: { value } });
}

export const moreOf = (row: HTMLElement): HTMLDetailsElement => {
  const more = row.querySelector<HTMLDetailsElement>("details.setting-more");
  if (more === null) throw new Error("the row has no More");
  return more;
};

/** The text of a row that shows without a press: all of it but More. */
export function outside(row: HTMLElement): string {
  const copy = row.cloneNode(true) as HTMLElement;
  moreOf(copy).remove();
  return copy.textContent ?? "";
}

/** The text of each element the control's aria-describedby names, in its order. */
export const describedBy = (control: Element): string[] =>
  (control.getAttribute("aria-describedby") ?? "").split(" ").filter((id) => id !== "").map((id) => document.getElementById(id)?.textContent ?? `missing ${id}`);

/** Expects the row of `key` to have its name, its sentence, a control or a value, and a closed More, last, that holds the rest of the help. `shown` is for a row with no control. */
export function expectRow(row: HTMLElement, key: string, { name, shown = SHOWN_ONLY.has(key) }: { name?: string; shown?: boolean } = {}): void {
  const help = settingHelp(key)!;
  const label = settingLabel(key, row.dataset.scope);
  expect(row.querySelector(".setting-name")?.textContent, key).toBe(name ?? help.title);
  const sentence = row.querySelector(".setting-help")?.textContent ?? "";
  expect(sentence.endsWith("."), key).toBe(true);
  expect(help.what.startsWith(sentence), key).toBe(true);

  const control = row.querySelector(".setting-control")!;
  if (shown) expect(control.querySelector(".setting-value")?.textContent, key).toBeTruthy();
  else expect(control.querySelector("input, .k-select"), key).not.toBeNull();

  const more = moreOf(row);
  expect(more.open, key).toBe(false);
  expect(row.lastElementChild, key).toBe(more);
  expect(more.querySelector("summary")?.textContent, key).toBe(`More about ${label}`);
  const text = more.textContent ?? "";
  const { range } = help;
  const wanted = [
    help.what.slice(sentence.length).trim(),
    help.when,
    `Default: ${help.default}`,
    APPLIES[help.takesEffect],
    ...(help.options ?? []).map((o) => o.text),
    ...(range?.min !== undefined && range.max !== undefined ? [`Range: ${range.min}–${range.max}`] : []),
  ];
  for (const part of wanted) expect(text, key).toContain(part);
  within(more).getByRole("link", { name: `Link to ${label}`, hidden: true });
  const reset = within(more).queryByRole("button", { name: `Reset ${label} to default`, hidden: true });
  expect(reset !== null, key).toBe(!shown);
  // No control here changes a setting by itself.
  expect(text, key).not.toContain("A press runs");
}
