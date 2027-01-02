import { cut, safeText } from "../text.js";
import { MAX_FACT } from "./model.js";

/**
 * Other people's text for an evidence fact: cut to at most `max`, escaped and
 * JSON-quoted, and cut further while the fact would pass MAX_FACT, so a text
 * of quotes or control characters still posts.
 */
export function quotedFact(lead: string, text: string, max: number): string {
  for (let n = max; n > 0; n = Math.floor(n * 0.8)) {
    const fact = `${lead}${JSON.stringify(safeText(cut(text, n)))}`;
    if (fact.length <= MAX_FACT) return fact;
  }
  return `${lead}""`;
}
