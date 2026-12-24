import { type BoundFunctions, fireEvent, type queries, screen, within } from "@testing-library/react";

/** Opens the options of the Board's track with this name and gives them. */
export function options(track: string): BoundFunctions<typeof queries> {
  fireEvent.click(screen.getByRole("button", { name: `Options for ${track}` }));
  return within(screen.getByRole("menu", { name: `Options for ${track}` }));
}
