import { safeText } from "../text.js";

/** The longest reason the clerk keeps from an error. */
const MAX_REASON = 300;

/**
 * An error's message on one line, escaped and cut to MAX_REASON. A leaf module, so the clerk,
 * the held-finding flow and the watchdog share it without importing each other's values.
 */
export function errorReason(error: unknown): string {
  const line = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
  return safeText(line.length > MAX_REASON ? `${line.slice(0, MAX_REASON - 1)}…` : line);
}
