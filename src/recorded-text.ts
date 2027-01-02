import { SECRET_PATTERNS } from "./secrets.js";
import { cut, LINE_END, redactUrl, safeText, withoutPaths } from "./text.js";

/** What Klyro keeps or prints of an error's text: the record of failed job steps, and the lookout. */

const MAX_ERROR = 200;
const SECRET_LEFT_OUT = "(error text left out: it may hold a secret)";

/** Whether a text holds the start of a known kind of token. */
export function mayHoldSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => text.includes(pattern));
}

/** An error's first line, redacted: without paths and sign-ins in links, and none of it when it may hold a token. */
export function recordedText(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).trim();
  if (mayHoldSecret(text)) return SECRET_LEFT_OUT;
  const line = text.split(LINE_END)[0] ?? "";
  return line === "" ? "(no error text)" : cut(safeText(withoutPaths(redactUrl(line))), MAX_ERROR);
}
