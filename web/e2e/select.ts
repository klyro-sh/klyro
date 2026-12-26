import type { Locator } from "playwright-core";

/** Picks the option with `value` in the dropdown `locator` finds. How a dropdown is built is known here alone. */
export async function chooseOption(locator: Locator, value: string, options: { readonly timeout?: number } = {}): Promise<void> {
  await locator.selectOption(value, options);
}
