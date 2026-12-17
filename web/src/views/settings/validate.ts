import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help.js";

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * The message for a value the server would refuse, checked as src/config.ts checks it; undefined when it is fine.
 * No JSX and no browser API, so test/settings-validate.test.ts checks it against the server's own setConfigValue.
 */
export function invalid(setting: string, value: string): string | undefined {
  // POST /api/settings takes a value of at most 200 characters (settingsChange in src/web/schemas.ts).
  if (value.length > 200) return "At most 200 characters.";
  const help = SETTINGS_HELP[setting];
  if (help?.range !== undefined) {
    if (value === "null") return undefined;
    // The server reads the value as JSON: "05" is not a number there, "1e1" is 10.
    const n = jsonNumber(value);
    const { min = 0, max = Number.MAX_SAFE_INTEGER } = help.range;
    return Number.isInteger(n) && n >= min && n <= max ? undefined : `Must be a whole number from ${min} to ${max}.`;
  }
  if (setting === "timeZone") {
    if (value === "") return "Must be an IANA time zone such as Europe/Sofia.";
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
      return undefined;
    } catch {
      return "Must be an IANA time zone such as Europe/Sofia.";
    }
  }
  if (setting === "awayHours" && value !== "null") {
    const hours = JSON.parse(value) as { start: string; end: string };
    return invalidTime(hours.start) ?? invalidTime(hours.end);
  }
  // The server reads the value as JSON first, so 123 or true would be stored as a number or a boolean, not a name.
  // A model is a name of at least one character: "" would be stored as an empty name, which the server refuses.
  if (setting.endsWith(".model") && value !== "null" && jsonValue(value) !== undefined && (typeof jsonValue(value) !== "string" || jsonValue(value) === "")) {
    return "Must be a model name, such as opus.";
  }
  return undefined;
}

/** The message for one away-hours time the server would refuse; undefined when it is fine. */
export function invalidTime(time: string): string | undefined {
  return TIME.test(time) ? undefined : "Must be a 24-hour time such as 23:00.";
}

/** The value as JSON, or undefined when it is not JSON (the server then takes it as text). */
function jsonValue(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function jsonNumber(value: string): number {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "number" ? parsed : Number.NaN;
  } catch {
    return Number.NaN;
  }
}
