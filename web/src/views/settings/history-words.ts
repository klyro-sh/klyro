import { RUNTIME_ID } from "../../../../src/patterns.js";
import { SESSION_ROLES } from "../../../../src/runtimes/choices.js";
import { type LoggedChange, SIGNED_SWITCHES } from "../../../../src/web/shared-admin.js";
import { runtimeSetting, settingHelp, SETTINGS_HELP } from "../../../../src/web/shared-settings-help.js";
import { areaOf } from "./areas.js";

/**
 * The words of Settings > History: what a line of settings.log says of a
 * setting, read from its `change`, or from its command where it has none. A
 * line is data that another program may have written, so every value may have
 * any shape, and every key any text.
 */

/** The longest value a row shows; More has it whole. */
const LONGEST = 60;
const cut = (text: string): string => {
  const characters = [...text];
  return characters.length > LONGEST ? `${characters.slice(0, LONGEST).join("")}…` : text;
};

type Json = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isTexts = (value: unknown): value is readonly string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
/** The value of an object's own field, else undefined. */
const fieldOf = (value: unknown, name: string): unknown => (isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined);

/** Whether two JSON values are the same, in whatever order an object has its fields. */
export function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => same(item, b[i]));
  if (isObject(a) && isObject(b)) {
    const names = Object.keys(a);
    return names.length === Object.keys(b).length && names.every((name) => Object.hasOwn(b, name) && same(a[name], b[name]));
  }
  return a === b;
}

// ---- The setting ----

const AGENTS = "sessions.agents";
const HELPER = `${AGENTS}.`;

/** The helper agent whose model a key is, or undefined. */
const helperOf = (key: string): string | undefined => (key.startsWith(HELPER) && key.length > HELPER.length ? key.slice(HELPER.length) : undefined);

/** The names of settings that are gone, which a change from before can still name. */
const GONE: Readonly<Record<string, string>> = { "selfImprovement.track": "Triage track" };

/** A setting's name, and the row it leads to where the page has one. */
export interface SettingName {
  readonly name: string;
  readonly row?: { readonly key: string; readonly scope?: string };
}

/** The name of the setting of a line; `nameOf` gives a track's short name. */
export function settingName(key: string, track: string | undefined, nameOf: (ref: string) => string): SettingName {
  const helper = helperOf(key);
  if (helper !== undefined) return { name: `${helper} Model`, row: { key: AGENTS, scope: helper } };
  const title = key === "track.name" ? "Name" : (settingHelp(key)?.title ?? (Object.hasOwn(GONE, key) ? GONE[key] : undefined) ?? key);
  return {
    name: track === undefined ? title : `${nameOf(track)}: ${title}`,
    ...(areaOf(key) === undefined ? {} : { row: { key, ...(track === undefined ? {} : { scope: track }) } }),
  };
}

// ---- Values ----

/** The keys of the catalogue whose value is a list or an object; another key of it expects one plain value. */
export const STRUCTURED: ReadonlySet<string> = new Set([
  "sensitivePaths",
  "gates.sensitiveExcept",
  "gates.folderTrust",
  "sessions.sandbox.writable",
  "sessions.network.allow",
  "sessions.agents",
  "qualityGate.requiredScanners",
  "github.acceptedBypass",
  "janitor.disposableIgnored",
  "providers.linear",
  "providers.repoCodeHosts",
  "runtimes",
]);

/** Whether a key takes one plain value, so that a list or an object is not what it expects. */
function isPlain(key: string): boolean {
  if (key === "track.name" || helperOf(key) !== undefined || Object.hasOwn(GONE, key)) return true;
  return settingHelp(key) !== undefined && !STRUCTURED.has(key) && !["local", "localModel", "provider"].includes(runtimeSetting(key)?.setting ?? "");
}

/** A list or an object where the key may hold one. Its own text would be JSON, so a row does not show it. */
const isWhole = (key: string, value: unknown): boolean => typeof value === "object" && value !== null && !isPlain(key);

/** Away hours are one value of the page, "Off" when there are none; undefined for another key or shape. */
function hoursText(key: string, value: unknown): string | undefined {
  if (key !== "awayHours") return undefined;
  if (value === null) return "Off";
  const [start, end] = [fieldOf(value, "start"), fieldOf(value, "end")];
  return typeof start === "string" && typeof end === "string" ? `${start}–${end}` : undefined;
}

/** A value as a row reads it. One of a shape its key does not expect is its JSON. */
export function valueText(key: string, value: unknown): string {
  const hours = hoursText(key, value);
  if (hours !== undefined) return cut(hours);
  if (value === true) return "On";
  if (value === false) return "Off";
  if (value === "") return "empty";
  return cut(typeof value === "string" ? value : (JSON.stringify(value) ?? ""));
}

const listText = (items: readonly string[]): string => cut(items.map((item) => (item === "" ? "empty" : item)).join(", "));

/** The items of `list` that `other` does not hold; an item that stands twice needs two there. */
function without(list: readonly string[], other: readonly string[]): string[] {
  const left = [...other];
  return list.filter((item) => {
    const at = left.indexOf(item);
    if (at !== -1) left.splice(at, 1);
    return at === -1;
  });
}

/** No away hours is the value "Off", not a value that is missing. */
const unset = (key: string, value: unknown): boolean => value === null && hoursText(key, value) === undefined;

/** A value as a row that names it alone reads it, or undefined for one that is missing or a list or an object. */
export function writtenValue(key: string, value: unknown): string | undefined {
  return value === undefined || unset(key, value) || isWhole(key, value) ? undefined : valueText(key, value);
}

/** What a change did, in words. */
export function changeWords({ setting: key, before, after }: LoggedChange): string {
  const text = (value: unknown) => valueText(key, value);
  if (same(before, after)) return `Set to ${writtenValue(key, after) ?? "the same value"} again`;
  if (before === undefined) return isWhole(key, after) ? "Added" : `Added: ${text(after)}`;
  if (after === undefined) return isWhole(key, before) ? "Removed" : `Removed, was ${text(before)}`;
  if (unset(key, before)) return isWhole(key, after) ? "Set, was not set" : `Set to ${text(after)}, was not set`;
  if (unset(key, after)) return isWhole(key, before) ? "Now not set" : `Now not set, was ${text(before)}`;
  if (!isPlain(key) && isTexts(before) && isTexts(after)) {
    const [added, removed] = [without(after, before), without(before, after)];
    if (added.length === 0 && removed.length === 0) return "Same entries, another order";
    return [...(added.length > 0 ? [`Added ${listText(added)}.`] : []), ...(removed.length > 0 ? [`Removed ${listText(removed)}.`] : [])].join(" ");
  }
  if (isWhole(key, before) || isWhole(key, after)) return "Changed";
  return `${text(before)} to ${text(after)}`;
}

// ---- Loosened ----

/** What loosens a safety check: a change to one value, an entry more, or an entry less. */
type Loosening = { readonly to: unknown } | "added" | "removed";

/** A key as the two tables below name it: a runtime's setting is the same for any id. */
export function ruleKey(key: string): string {
  const parts = runtimeSetting(key);
  return parts === undefined ? key : `runtimes.<id>.${parts.setting}`;
}

/** The high-risk keys of the catalogue whose loosening value it does not name itself (`confirm.value`), by `ruleKey`. */
export const LOOSENS: Readonly<Record<string, Loosening>> = {
  "gates.autoMerge": { to: SIGNED_SWITCHES.autoMerge },
  "gates.holdNewDependencies": { to: SIGNED_SWITCHES.holdNewDependencies },
  "gates.requireSignature": { to: SIGNED_SWITCHES.requireSignature },
  // No signature is checked on a branch.
  "updates.channel": { to: "branch" },
  "gates.acceptResults": { to: "auto" },
  "gates.messagePeople": { to: "decide" },
  "gates.breakingChanges": { to: "decide" },
  "gates.folderTrust": "added",
  "gates.sensitiveExcept": "added",
  "identity.signIn": { to: false },
  "sessions.sandbox.whenUnavailable": { to: "guard-only" },
  "sessions.sandbox.writable": "added",
  "sessions.network.allow": "added",
  "runtimes.<id>.permissionMode": { to: "bypassPermissions" },
  // The old keys of the claude-code runtime, which a change of the whole of `sessions` can still set.
  "sessions.permissionMode": { to: "bypassPermissions" },
  "sessions.plugin": { to: false },
  "selfImprovement.fixes": { to: "prs" },
  "github.acceptedBypass": "added",
  "janitor.disposableIgnored": "added",
  sensitivePaths: "removed",
  "qualityGate.requiredScanners": "removed",
};

/** The high-risk keys, by `ruleKey`, where no value is looser than another: a choice, a name or an address. They are not marked. */
export const NO_DIRECTION: ReadonlySet<string> = new Set([
  "defaultRuntime",
  // Accepting a finding needs the owner's signature at both values.
  "gates.upheldFindings",
  // The same hosts either way.
  "sessions.network.egressProxy",
  "runtimes",
  "runtimes.<id>.command",
  "runtimes.<id>.local",
  "runtimes.<id>.localModel",
  "runtimes.<id>.provider",
  "sessions.claude",
  "sessions.manager.runtime",
  "sessions.worker.runtime",
  "sessions.triage.runtime",
  "sessions.track-author.runtime",
  "sessions.agentRuntimes.klyro-brief-reviewer",
  "sessions.agentRuntimes.klyro-code-reviewer",
  "sessions.agentRuntimes.klyro-premise-checker",
  "sessions.agentRuntimes.klyro-security-reviewer",
  "inbox.blindPickRuntime",
  "selfImprovement.repo",
  "remote.login",
  "remote.port",
  "remote.httpsPort",
  "qualityGate.semgrepConfig",
  "github.checksApp.id",
  "providers.tracker",
  "providers.linear",
  "providers.codeHost",
  "providers.repoCodeHosts",
]);

/** Whether the change of one setting, not of a group, loosens a safety check. */
function settingLoosens(key: string, before: unknown, after: unknown): boolean {
  if (same(before, after)) return false;
  const value = settingHelp(key)?.confirm?.value;
  if (value !== undefined) return after === value;
  const name = ruleKey(key);
  const rule = Object.hasOwn(LOOSENS, name) ? LOOSENS[name] : undefined;
  if (rule === undefined) return false;
  if (typeof rule === "object") return after === rule.to;
  const [was, is] = [isTexts(before) ? before : [], isTexts(after) ? after : []];
  return (rule === "added" ? without(is, was) : without(was, is)).length > 0;
}

/** Whether a change of the runtime `id` as a whole loosens: one that is added is measured by what its entry says. */
function runtimeLoosens(id: string, before: unknown, after: unknown): boolean {
  if (after === undefined) return false;
  return ["plugin", "permissionMode"].some((name) => settingLoosens(`runtimes.${id}.${name}`, fieldOf(before, name), fieldOf(after, name)));
}

/** Whether a change turned a safety check off, or made one ask or hold less. A group, such as `sessions`, is read setting by setting. */
export function loosens({ setting: key, before, after }: LoggedChange): boolean {
  if (key === "runtimes") return Object.keys(isObject(after) ? after : {}).some((id) => RUNTIME_ID.test(id) && runtimeLoosens(id, fieldOf(before, id), fieldOf(after, id)));
  const [group, id = "", ...rest] = key.split(".");
  if (group === "runtimes" && rest.length === 0) return RUNTIME_ID.test(id) && runtimeLoosens(id, before, after);
  const under = Object.keys(SETTINGS_HELP).filter((known) => known.startsWith(`${key}.`));
  if (under.length === 0 || settingHelp(key) !== undefined) return settingLoosens(key, before, after);
  return under.some((known) => {
    const path = known.slice(key.length + 1).split(".");
    return settingLoosens(known, path.reduce(fieldOf, before), path.reduce(fieldOf, after));
  });
}

// ---- A line with no `change` ----

/** What a command says, where its line does not hold the change. */
export type ReadCommand =
  /** A setting and the value it was given; none for `default`. */
  | { readonly kind: "set"; readonly setting: string; readonly track?: string; readonly value?: unknown }
  | { readonly kind: "prompt"; readonly role: string; readonly cleared: boolean }
  /** What was done, in words. */
  | { readonly kind: "done"; readonly text: string }
  /** A line that is no command. */
  | { readonly kind: "text" }
  /** A command this page has no words for. */
  | { readonly kind: "unknown" };

/** The words of a command as `shellQuote` (src/text.ts) writes them; undefined for one written another way. */
function shellWords(command: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  // A space, a quoted part, an escaped quote, or characters that need no quotes.
  for (const [part, space, quoted, escaped] of command.matchAll(/( )|'([^']*)'|\\(')|[^\s'"\\]+|[^]/g)) {
    if (space !== undefined) {
      if (word === undefined) return undefined;
      words.push(word);
      word = undefined;
    } else if (/^[\s'"\\]$/.test(part)) return undefined;
    else word = (word ?? "") + (quoted ?? escaped ?? part);
  }
  return word === undefined ? undefined : [...words, word];
}

/** A value as the settings service reads it: JSON, else the text itself. */
function readValue(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

const isSessionRole = (role: string): boolean => (SESSION_ROLES as readonly string[]).includes(role);

/** The config key of a role's setting, as `setRole` (src/settings.ts) picks it. */
const roleSetting = (role: string, key: string): string => (isSessionRole(role) || role === "worker.small" ? `sessions.${role}.${key}` : `${HELPER}${role}`);

/** `default` is a word of `klyro track set` and `klyro role set`; for `klyro config set` it is a value as any other. */
const given = (value: string) => (value === "default" ? {} : { value: readValue(value) });

/** Reads what a line's command did, as `changeCommand`, `actionCommand` and `roleCommand` write it. */
export function readCommand(command: string): ReadCommand {
  if (!command.startsWith("klyro ")) return { kind: "text" };
  const words = shellWords(command) ?? [];
  const [, group, action, a = "", b = "", c = ""] = words;
  switch (`${group} ${action} ${words.length}`) {
    case "config set 5":
      return { kind: "set", setting: a, value: readValue(b) };
    case "track set 6":
      return { kind: "set", setting: `track.${b}`, track: a, ...given(c) };
    case "track name 5":
      return { kind: "set", setting: "track.name", track: a, value: b };
    case "role set 6":
      return { kind: "set", setting: roleSetting(a, b), ...given(c) };
    case "role prompt 4":
    case "role prompt 5":
    case "role prompt 6":
      return { kind: "prompt", role: a, cleared: b === "--clear" };
    case "remote keys 5":
      return a === "remove" ? { kind: "done", text: "Removed a device's passkey" } : { kind: "unknown" };
    default:
      return command === "klyro uninstall" ? { kind: "done", text: "Uninstalled the scheduled jobs" } : { kind: "unknown" };
  }
}

/** What a command set, in words. It tells no value from before. */
export function setWords({ setting: key, value }: Extract<ReadCommand, { kind: "set" }>): string {
  if (key === "track.name" && value === "") return "Back to the name from its issue";
  if (value === undefined) return "Set to its default";
  if (unset(key, value)) return "Set to no value";
  if (!isPlain(key) && isTexts(value)) return value.length === 0 ? "Set to an empty list" : `Set to ${listText(value)}`;
  return isWhole(key, value) ? "Set to the value under More" : `Set to ${valueText(key, value)}`;
}

/** The name of a role's prompt additions: "Worker: Prompt additions", "Track author: Prompt additions". */
export const promptName = (role: string): string => `${isSessionRole(role) ? (role.charAt(0).toUpperCase() + role.slice(1)).replaceAll("-", " ") : role}: Prompt additions`;
