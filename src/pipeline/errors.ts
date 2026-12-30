import { safeText } from "../text.js";

/** The longest error reason the clerk shows the owner, in UTF-16 units. A refusal that lists names keeps within it (src/secret-store/outgoing.ts). */
export const MAX_REASON = 300;

/**
 * An error's message on one line, escaped and cut to MAX_REASON. A leaf module, so the clerk,
 * the held-finding flow and the watchdog share it without importing each other's values.
 */
export function errorReason(error: unknown): string {
  const line = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
  return safeText(line.length > MAX_REASON ? `${line.slice(0, MAX_REASON - 1)}…` : line);
}
