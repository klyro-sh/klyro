import { CLOCK_TIME, REPO_NAME, REPO_NUMBER } from "../../../../src/patterns.js";
import { GITHUB_ACTIONS_APP_ID, GITHUB_ACTIONS_APP_REFUSED, SETTINGS_HELP } from "../../../../src/web/shared-settings-help.js";

/** What a row knows of its setting's type; the catalogue does not say it. */
export interface ValueKind {
  /** The setting can be unset, which is sent as "null". */
  readonly nullable?: boolean | undefined;
  /** A number that takes a fraction. */
  readonly fraction?: boolean | undefined;
}

/**
 * The message for a single value the server would refuse (a list's is invalidList's), checked as src/config.ts checks it; undefined when it is fine.
 * No JSX and no browser API, so test/settings-validate.test.ts checks it against the server's own setConfigValue.
 */
export function invalid(setting: string, value: string, { nullable = false, fraction = false }: ValueKind = {}): string | undefined {
  if (nullable && value === "null") return undefined;
  // The server reads the value as JSON first, so 123 or true would not be stored as text.
  if (setting === "qualityGate.semgrepConfig" && (value === "" || jsonValue(value) !== undefined)) return "Must be one ruleset, such as p/default.";
  if (setting === "github.checksApp.id") return invalidAppId(value);
  // An absolute path, or a name with no slash, no white space and no leading dash; the server itself takes any text.
  if (setting === "runtimes.claude-code.command" && (!/^(\/|[^\s/-][^\s/]*$)/.test(value) || jsonValue(value) !== undefined)) {
    return "Must be a name on PATH, such as claude, or an absolute path, such as /opt/claude.";
  }
  // POST /api/admin/config takes 4000 characters, and a path may need more than the 200 below.
  if (setting === "snapshots.dir") {
    if (value.length > 4000) return "At most 4000 characters.";
    return value.startsWith("/") ? undefined : "Must be an absolute folder path, such as /Users/me/backups.";
  }
  // POST /api/settings takes a value of at most 200 characters (settingsChange in src/web/schemas.ts).
  if (value.length > 200) return "At most 200 characters.";
  const help = SETTINGS_HELP[setting];
  if (help?.range !== undefined) {
    // The server reads the value as JSON: "05" is not a number there, "1e1" is 10.
    const n = jsonNumber(value);
    const { min = 0, max = Number.MAX_SAFE_INTEGER } = help.range;
    if (n >= min && n <= max && (fraction || Number.isInteger(n))) return undefined;
    return `Must be a ${fraction ? "" : "whole "}number from ${min} to ${max}.`;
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
  if (setting === "awayHours") {
    const hours = JSON.parse(value) as { start: string; end: string } | null;
    return invalidTime(hours?.start ?? "") ?? invalidTime(hours?.end ?? "");
  }
  if (setting === "memoryDigest.at") return invalidTime(value);
  if (setting === "selfImprovement.repo") return REPO_NAME.test(value) ? undefined : "Must be owner/repo.";
  if (setting === "selfImprovement.track") return REPO_NUMBER.test(value) ? undefined : "Must be owner/repo#number, such as klyro-sh/klyro#14.";
  // The server reads the value as JSON first, so 123 or true would be stored as a number or a boolean, not a name.
  // A model is a name of at least one character: "" would be stored as an empty name, which the server refuses.
  if (setting.endsWith(".model") && jsonValue(value) !== undefined && (typeof jsonValue(value) !== "string" || jsonValue(value) === "")) {
    return "Must be a model name, such as opus.";
  }
  return undefined;
}

/** The message for a list setting's whole value, as JSON; its items are checked as they are added (invalidItem). */
export function invalidList(setting: string, value: string): string | undefined {
  // POST /api/admin/sign and POST /api/admin/config take a value of at most 4000 characters (src/web/schemas-admin.ts).
  if (value.length > 4000) return "At most 4000 characters in all.";
  if ((setting === "sensitivePaths" || setting === "gates.sensitiveExcept") && (JSON.parse(value) as unknown[]).length > 200) return "At most 200 entries.";
  return undefined;
}

function invalidAppId(value: string): string | undefined {
  const id = jsonNumber(value);
  if (!Number.isSafeInteger(id) || id < 1) return "Must be a whole number, 1 or more.";
  return id === GITHUB_ACTIONS_APP_ID ? GITHUB_ACTIONS_APP_REFUSED : undefined;
}

/** The message for a new item of a list setting; undefined when it is fine. Only a folder is checked more strictly than src/config.ts does. */
export function invalidItem(setting: string, item: string): string | undefined {
  switch (setting) {
    case "sessions.network.allow":
      return /^(\*\.)?[A-Za-z0-9.-]+(:\d+)?$/.test(item) ? undefined : "Must be a host such as example.com or *.example.com.";
    case "sessions.sandbox.writable":
      return item.startsWith("/") && !item.split("/").includes("..") ? undefined : "Must be an absolute folder path such as /Users/me/.cache/tool, with no .. in it.";
    case "github.acceptedBypass":
      return REPO_NAME.test(item) ? undefined : "Must be owner/repo.";
    case "sensitivePaths":
      return item !== "" && item.length <= 200 && !/^\.{0,2}\//.test(item) ? undefined : "Must be relative to the repo's top folder, such as deploy/**, and at most 200 characters.";
    case "gates.sensitiveExcept":
      return item.length <= 200 && !/^(?:[A-Za-z0-9-]+\/[A-Za-z0-9._-]+:)?(?:\.{0,2}\/|$)/.test(item)
        ? undefined
        : "Must be relative to the repo's top folder, such as src/plugin/** or owner/repo:build.ts, and at most 200 characters.";
    default:
      return undefined;
  }
}

/** The message for one time of day the server would refuse; undefined when it is fine. */
export function invalidTime(time: string): string | undefined {
  return CLOCK_TIME.test(time) ? undefined : "Must be a 24-hour time such as 23:00.";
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
