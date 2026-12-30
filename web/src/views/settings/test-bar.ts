import { act, fireEvent, screen } from "@testing-library/react";
import { settingLabel } from "./SettingRow";
import { CONTROL } from "./test-row";

// What the suites read of the bar that has the page's one Save.

const find = <T extends HTMLElement>(selector: string) => document.querySelector<T>(`.setting-bar ${selector}`);

/** The bar's line for the change it shows; undefined while there is no bar. */
export const barLine = () => find(".k-save-text > p")?.textContent ?? undefined;
export const barCommand = () => find(".k-save-text > p > code")?.textContent ?? undefined;
export const barError = () => find(".k-save-error")?.textContent ?? undefined;
/** "Ran: …" above the next change. */
export const barRan = () => find(".setting-bar-ran")?.textContent ?? undefined;
/** The hidden line that a screen reader hears. */
export const barSpoken = () => document.querySelector("[data-bar-status]")?.textContent;

export function barButton(name: "Save" | "Undo"): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>(".setting-bar .k-save-actions button")].find((b) => b.textContent === name);
  if (button === undefined) throw new Error(`the bar has no ${name}`);
  return button;
}

/** The buttons of "All n changes", in their order. */
export const barList = () => [...document.querySelectorAll<HTMLButtonElement>(".setting-bar-list li button")];

/** The bar's Save while it shows a change of the setting labelled `label` that it can save; null else. */
export function saveOfLabel(label: string): HTMLButtonElement | null {
  if (barLine()?.startsWith(`${label}: `) !== true || barError()?.startsWith("Not changed") === false) return null;
  return barButton("Save");
}
export const saveOf = (key: string, scope?: string) => saveOfLabel(settingLabel(key, scope));

/** Presses the bar's Save, which must show the change of the setting labelled `label`. */
export async function saveLabel(label: string): Promise<void> {
  const save = saveOfLabel(label);
  if (save === null) throw new Error(`the bar has no Save for ${label}: it says ${barLine() ?? "nothing"}`);
  await act(async () => void fireEvent.click(save));
}
export const saveKey = (key: string, scope?: string) => saveLabel(settingLabel(key, scope));

/** Presses the switch labelled `label`, then the bar's Save. */
export async function flipLabel(label: string): Promise<void> {
  await act(async () => void fireEvent.click(screen.getByLabelText(label, CONTROL)));
  await saveLabel(label);
}
export const flipKey = (key: string, scope?: string) => flipLabel(settingLabel(key, scope));
