import type { Locator } from "playwright-core";

/** Brings `locator` into sight and waits until the page has said so: a scroll closes an open list, and its event comes a frame late. */
export async function intoSight(locator: Locator, options: { readonly timeout?: number } = {}): Promise<void> {
  await locator.evaluate(
    async (element) => {
      element.scrollIntoView({ block: "nearest" });
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    },
    undefined,
    options,
  );
}

/** Picks the option with `value` in the dropdown `locator` finds: a click on the field, then one on the option. How a dropdown is built is known here and in the checks of `select-open` alone. */
export async function chooseOption(locator: Locator, value: string, options: { readonly timeout?: number } = {}): Promise<void> {
  await intoSight(locator, options);
  await locator.click(options);
  // From the page: with its list open, a locator by label finds the list too.
  await locator.page().locator(`.k-select-list:popover-open [data-value=${JSON.stringify(value)}]`).click(options);
}
