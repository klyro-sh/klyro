import { cut, safeText } from "./text.js";

/** The longest text shown from GitHub, in UTF-16 units. */
export const MAX_SHOWN = 200;

/** Text from GitHub, escaped and cut for the page. Its own output comes back unchanged. */
export function shown(text: string): string {
  return cut(safeText(text), MAX_SHOWN);
}
