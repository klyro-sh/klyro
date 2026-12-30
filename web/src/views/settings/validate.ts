import { parseRepoName } from "../../../../src/github/refs.js";
import { WORKSPACE } from "../../../../src/linear/refs.js";
import { REPO_KEY } from "../../../../src/refs.js";
import { CLOCK_TIME, isLocalAddress, isRepoName, LINEAR_PREFIX, LOCAL_MODEL, PROVIDER_MODEL, REPO_NAME, RESERVED_KEYS, RUNTIME_ID, SECRET_NAME, UUID } from "../../../../src/patterns.js";
import type { RuntimeKind } from "../../../../src/runtimes/choices.js";
import { GITHUB_ACTIONS_APP_ID, GITHUB_ACTIONS_APP_REFUSED, runtimeSetting, settingHelp } from "../../../../src/web/shared-settings-help.js";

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
  if (runtimeSetting(setting)?.setting === "command" && (!/^(\/|[^\s/-][^\s/]*$)/.test(value) || jsonValue(value) !== undefined)) {
    return "Must be a name on PATH, such as claude, or an absolute path, such as /opt/claude.";
  }
  // POST /api/admin/config takes 4000 characters, and a path may need more than the 200 below.
  if (setting === "snapshots.dir") {
    if (value.length > 4000) return "At most 4000 characters.";
    return value.startsWith("/") ? undefined : "Must be an absolute folder path, such as /Users/me/backups.";
  }
  // POST /api/settings takes a value of at most 200 characters (settingsChange in src/web/schemas.ts).
  if (value.length > 200) return "At most 200 characters.";
  const help = settingHelp(setting);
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
  if (setting === "releaseReminder.repo") return value === "null" || REPO_NAME.test(value) ? undefined : "Must be owner/repo. Clear the field to turn the reminder off.";
  // The server reads the value as JSON first, so 123 or true would be stored as a number or a boolean, not a name.
  // A model is a name of at least one character: "" would be stored as an empty name, which the server refuses.
  if ((setting.endsWith(".model") || setting === "inbox.blindPickModel") && jsonValue(value) !== undefined && (typeof jsonValue(value) !== "string" || jsonValue(value) === "")) {
    return "Must be a model name, such as opus.";
  }
  return undefined;
}

/** The message for a list setting's whole value, as JSON; its items are checked as they are added (invalidItem). */
export function invalidList(setting: string, value: string): string | undefined {
  // POST /api/admin/sign and POST /api/admin/config take a value of at most 4000 characters (src/web/schemas-admin.ts).
  if (value.length > 4000) return "At most 4000 characters in all.";
  if ((setting === "sensitivePaths" || setting === "gates.sensitiveExcept") && (JSON.parse(value) as unknown[]).length > 200) return "At most 200 entries.";
  if (setting === "gates.folderTrust") {
    const repos = JSON.parse(value) as unknown[];
    if (repos.length > 100) return "At most 100 repositories.";
    if (new Set(repos).size !== repos.length) return "Lists a repository twice.";
  }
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
    case "gates.folderTrust":
      return isRepoName(item) && item === item.toLowerCase() ? undefined : "Must be owner/repo in lower case.";
    case "providers.repoCodeHosts":
      return REPO_KEY.test(item) ? undefined : "Must be owner/repo in lower case.";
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

/*
 * What the form that adds a runtime names of each kind. In src/ only a runtime's own folder may name its program
 * (test/runtime-seam.test.ts), so the page has its own copy; test/settings-validate.test.ts holds it to the server's.
 */

/** The servers a `local-pi` runtime can ask, as its `local.server` names them. */
export const LOCAL_SERVERS = ["rec", "openai-compatible"] as const;
export type LocalServer = (typeof LOCAL_SERVERS)[number];
/** The one model the `rec` server has. */
export const REC_MODEL = "flint";
/** The program each kind runs when its entry names none, and the one Klyro runs for each local server. */
export const RUNTIME_PROGRAMS: Readonly<Record<Exclude<RuntimeKind, "local-pi"> | LocalServer, string>> = {
  "claude-code": "claude",
  codex: "codex",
  opencode: "opencode",
  rec: "rec",
  "openai-compatible": "pi",
};

/** The message for the id of a runtime to add; `taken` holds the ids that are configured. */
export function invalidRuntimeId(id: string, taken: readonly string[] = []): string | undefined {
  if (!RUNTIME_ID.test(id)) return "Must be a lowercase letter, then up to 31 lowercase letters, digits or -.";
  if (RESERVED_KEYS.has(id)) return "This name cannot be an id. Pick another.";
  return taken.includes(id) ? "A runtime has this id already. Pick another, or change that one's settings above." : undefined;
}

/** A local server as its fields hold it: the model and the address stay as typed while `rec`, which takes neither, is picked. */
export interface LocalDraft {
  readonly server: LocalServer;
  readonly model: string;
  readonly baseUrl: string;
}

/** The `local` value a draft stands for, in the order the server writes it. */
export function localValue({ server, model, baseUrl }: LocalDraft): Readonly<Record<string, string>> {
  return server === "rec" ? { server, model: REC_MODEL } : { server, model: model.trim(), baseUrl: baseUrl.trim() };
}

/** The messages for the model and the address of a local server the server would refuse. */
export function invalidLocal({ server, model, baseUrl }: LocalDraft): { readonly model?: string; readonly baseUrl?: string } {
  if (server === "rec") return {};
  return {
    ...(LOCAL_MODEL.test(model.trim()) ? {} : { model: "Must be a model name of letters, digits, ., _, :, / or -, at most 160 characters." }),
    ...(isLocalAddress(baseUrl.trim()) ? {} : { baseUrl: "Must be an address on this machine, such as http://127.0.0.1:8080/v1." }),
  };
}

/** The providers an `opencode` runtime can ask, as its `provider.api` names them. */
export const PROVIDER_APIS = ["anthropic", "openai"] as const;
export type ProviderApi = (typeof PROVIDER_APIS)[number];

/** The `provider` of an `opencode` runtime as its fields hold it. `secret` is the name of a stored secret, never a key. */
export interface ProviderDraft {
  readonly api: ProviderApi;
  readonly model: string;
  readonly secret: string;
}

/** The `provider` value a draft stands for, in the order the server writes it. */
export function providerValue({ api, model, secret }: ProviderDraft): ProviderDraft {
  return { api, model: model.trim(), secret: secret.trim() };
}

/** Whether a secret of this name is Klyro's own, which the server gives to no AI provider. */
export const isOwnSecret = (name: string): boolean => name.startsWith("klyro-");

/**
 * The messages for the model and the secret's name of a provider the server would refuse. A text that starts as both
 * providers' keys do is refused too, though the server would take it as a model: it would stand in the config, in the
 * command and in the log of the settings.
 */
export function invalidProvider(draft: ProviderDraft): { readonly model?: string; readonly secret?: string } {
  const { model, secret } = providerValue(draft);
  const key = "This looks like an API key. Store it with klyro secret set <name>.";
  const modelError = model.startsWith("sk-") ? key : PROVIDER_MODEL.test(model) ? undefined : "Must be a model's id of letters, digits, ., _ or -, starting with a letter or a digit.";
  const secretError = secret.startsWith("sk-")
    ? key
    : isOwnSecret(secret)
      ? "Names that start with klyro- are Klyro's own secrets. Store the key under another name."
      : SECRET_NAME.test(secret)
        ? undefined
        : "Must be a secret's name: a lowercase letter, then up to 62 lowercase letters, digits or -.";
  return { ...(modelError === undefined ? {} : { model: modelError }), ...(secretError === undefined ? {} : { secret: secretError }) };
}

/** The fields of `providers.linear`, in the order the server writes them. */
export const MAPPING_FIELDS = ["workspace", "prefix", "team", "repo"] as const;
export type MappingField = (typeof MAPPING_FIELDS)[number];
/** The Linear mapping as its fields hold it. */
export type MappingDraft = Readonly<Record<MappingField, string>>;

/** The `providers.linear` value a draft stands for: the server keeps the repo in lower case. */
export function mappingValue({ workspace, prefix, team, repo }: MappingDraft): MappingDraft {
  return { workspace: workspace.trim(), prefix: prefix.trim(), team: team.trim(), repo: repo.trim().toLowerCase() };
}

/** The rule of the server's own check, which takes more owners than GitHub's names allow. */
function isMappedRepo(repo: string): boolean {
  try {
    return parseRepoName(repo) === repo;
  } catch {
    return false;
  }
}

/** The messages for the fields of a mapping the server would refuse, checked as mappingSchema (src/linear/config.ts) checks them. */
export function invalidMapping(draft: MappingDraft): Partial<Record<MappingField, string>> {
  const { workspace, prefix, team, repo } = mappingValue(draft);
  return {
    ...(WORKSPACE.test(workspace) ? {} : { workspace: "Must be the workspace's URL name: lowercase letters, digits or -, and not only digits." }),
    ...(LINEAR_PREFIX.test(prefix) ? {} : { prefix: "Must be capital letters and digits, starting with a letter, such as APP." }),
    ...(UUID.test(team) ? {} : { team: "Must be the team's UUID, such as 11111111-1111-4111-8111-111111111111." }),
    ...(isMappedRepo(repo) ? {} : { repo: "Must be owner/repo." }),
  };
}

/** The value of `providers.repoCodeHosts`: each repo's code host, by the repo's name. */
export type RepoHosts = Readonly<Record<string, string>>;

/** The repos and hosts a JSON text holds; undefined when it is no object of texts or holds a key that is no repo. */
export function repoHosts(json: string): RepoHosts | undefined {
  const value = jsonValue(json);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return Object.entries(value).every(([repo, host]) => REPO_KEY.test(repo) && typeof host === "string") ? (value as RepoHosts) : undefined;
}

/** The message for one time of day the server would refuse; undefined when it is fine. */
export function invalidTime(time: string): string | undefined {
  return CLOCK_TIME.test(time) ? undefined : "Must be a 24-hour time such as 23:00.";
}

/** The value as JSON, or undefined when it is not JSON (the server then takes it as text). */
export function jsonValue(value: string): unknown {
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
