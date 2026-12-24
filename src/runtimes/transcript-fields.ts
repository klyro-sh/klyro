import { tableText } from "../text.js";

/** The fields every runtime's transcript reader cleans in the same way: they come from models and tools, and go into reports. */

/** A token count as `UsageLine` gives it: a safe non-negative integer, else 0. */
export function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** A model id as a report may print it: transcript text, so only a few characters stay and it is cut. Undefined when it is no text. */
export function modelId(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value.replace(/[^A-Za-z0-9._:/@-]/gu, "?").slice(0, 60) : undefined;
}

/** A helper's type, cut and escaped for a Markdown table; `unknown` when it is no text or blank. */
export function helperTypeText(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") return "unknown";
  return tableText([...value.slice(0, 120)].slice(0, 60).join(""));
}
