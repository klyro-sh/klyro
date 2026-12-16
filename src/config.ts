import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "./fsutil.js";
import { DEFAULT_GUARD_PERCENT, MAX_GUARD_PERCENT } from "./github/budget-guard-limits.js";
import { PROVIDER_IDS, type ProviderId } from "./refs.js";
import { REMOTE_CONTROL, type RemoteControl } from "./web/shared.js";

const clockTime = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "must be a 24-hour time such as 23:00");

const timeZone = z.string().refine(isValidTimeZone, "must be an IANA time zone such as Europe/Sofia");

/** Claude Code's `--permission-mode` choices. */
export const PERMISSION_MODES = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"] as const;
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
/** Models a helper agent's frontmatter may be switched to (src/roles.ts). */
export const AGENT_MODELS = ["haiku", "sonnet", "opus", "fable"] as const;

const modelSetting = () => z.string().min(1).nullable().default(null);
const effortSetting = () => z.enum(EFFORT_LEVELS).nullable().default(null);

/** The keys every session role has, shared by `roleSettings` and the worker's `workerSettings`. */
const roleShape = (defaults: { autoCompactPercent: number | null; remoteControl: RemoteControl }) => ({
  model: modelSetting(),
  effort: effortSetting(),
  /** Compact the conversation at this percentage of the auto-compact window; null leaves Claude Code's own threshold. */
  autoCompactPercent: z.number().int().min(1).max(100).nullable().default(defaults.autoCompactPercent),
  /** Claude Code's Remote Control at start: "off" waits for `/remote-control`, "owner" follows the owner's own Claude Code setting. */
  remoteControl: z.enum(REMOTE_CONTROL).default(defaults.remoteControl),
});

/** One session role's settings; an unset model or effort leaves Claude Code's own default. */
const roleSettings = (defaults: { autoCompactPercent: number | null; remoteControl: RemoteControl }) =>
  z.strictObject(roleShape(defaults)).prefault({});

/**
 * The worker's settings, and `small`: the model and effort of a worker the
 * runner starts on a `size: small` brief; each left null uses the worker's.
 */
const workerSettings = z
  .strictObject({
    ...roleShape({ autoCompactPercent: null, remoteControl: "off" }),
    small: z.strictObject({ model: modelSetting(), effort: effortSetting() }).prefault({}),
  })
  .prefault({});

/** The numeric id of the GitHub Actions App, whose check runs any workflow in a PR can create. */
export const GITHUB_ACTIONS_APP_ID = 15368;

/** A provider id: only one Klyro has passes, so an unknown id never reaches a provider lookup. */
const providerId = () => z.enum(PROVIDER_IDS, { error: () => `must be a provider Klyro has: ${PROVIDER_IDS.join(", ")}` });

export const configSchema = z.strictObject({
  version: z.literal(1).default(1),
  /** IANA time zone for away hours and daily jobs. Defaults to the machine's. */
  timeZone: timeZone.default(() => systemTimeZone()),
  /** Most worker sessions working at once, across all tracks. */
  maxWorkingSessions: z.number().int().min(1).max(20).default(3),
  /** When set, sessions route questions to the inbox in this window. */
  awayHours: z.strictObject({ start: clockTime, end: clockTime }).nullable().default(null),
  /**
   * Globs of files, relative to a repo's top folder, whose change the clerk
   * always asks you about before it merges, in every repo. They add to the
   * built-in list (src/pipeline/sensitive-paths.ts) and never remove from it.
   */
  sensitivePaths: z
    .array(
      z
        .string()
        .min(1)
        .max(200)
        .refine((glob) => !glob.startsWith("/") && !glob.startsWith("./") && !glob.startsWith("../"), "must be relative to the repo's top folder, with no leading /, ./ or ../"),
    )
    .max(200)
    .default([]),
  sessions: z
    .strictObject({
      /** The Claude Code CLI to run; a name on PATH or an absolute path. */
      claude: z.string().min(1).default("claude"),
      /** Passed as `--permission-mode`; unset leaves Claude Code's own default. */
      permissionMode: z.enum(PERMISSION_MODES).nullable().default(null),
      /** Load Klyro's Claude Code plugin (rules, playbooks, guards) into every session. */
      plugin: z.boolean().default(true),
      manager: roleSettings({ autoCompactPercent: 50, remoteControl: "owner" }),
      worker: workerSettings,
      /** The daily triage session; a model or effort left unset uses the manager's, the other two keys never do. */
      triage: roleSettings({ autoCompactPercent: null, remoteControl: "off" }),
      /**
       * A model per helper agent (`plugin/agents/<name>.md`), replacing its
       * frontmatter's; an agent left out keeps the shipped one (src/roles.ts).
       */
      agents: z.record(z.string().regex(/^klyro-[a-z0-9-]+$/, "must be a Klyro helper agent such as klyro-lookup"), z.enum(AGENT_MODELS)).default({}),
      sandbox: z
        .strictObject({
          /**
           * Start each session with Klyro's own Claude Code settings: deny rules
           * for credentials and Klyro's secrets, and for workers the Bash
           * sandbox with a network allowlist (src/sessions/sandbox.ts).
           */
          enabled: z.boolean().default(true),
          /**
           * What a worker does where the Bash sandbox cannot run (Linux without
           * bubblewrap or socat): "refuse" starts no worker; "guard-only" starts
           * it with the deny rules and the plugin's guard but no OS sandbox.
           */
          whenUnavailable: z.enum(["refuse", "guard-only"]).default("refuse"),
          /** More folders a worker's sandboxed commands may write to, beside its worktree, temp and the package caches. */
          writable: z.array(z.string().min(1)).default([]),
        })
        .prefault({}),
      network: z
        .strictObject({
          /** More hosts a worker's sandboxed commands may reach, beside GitHub and the package registries; `*.example.com` covers subdomains. */
          allow: z.array(z.string().regex(/^(\*\.)?[A-Za-z0-9.-]+(:\d+)?$/, "must be a host such as example.com or *.example.com")).default([]),
        })
        .prefault({}),
    })
    .prefault({}),
  inbox: z
    .strictObject({
      /** The local port the inbox page is served on, at http://localhost:<port>. */
      port: z.number().int().min(1024).max(65535).default(6767),
      /** Model for the second, blind pick on important decisions; unset uses Claude Code's default. */
      blindPickModel: z.string().min(1).nullable().default(null),
    })
    .prefault({}),
  snapshots: z
    .strictObject({
      /** Where daily snapshots go: an absolute path outside Klyro's own folders. Unset: ~/klyro-snapshots. */
      dir: z.string().refine((p) => p.startsWith("/"), "must be an absolute path").nullable().default(null),
      /** How many days of snapshots to keep. */
      keepDays: z.number().int().min(1).max(365).default(14),
    })
    .prefault({}),
  selfImprovement: z
    .strictObject({
      /** Run the daily friction triage and the weekly scorecard. */
      enabled: z.boolean().default(true),
      /** The Klyro repository the triage sends fixes to, as owner/repo; usually your own fork or clone's origin. */
      repo: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, "must be owner/repo").default("klyro-sh/klyro"),
      /**
       * The triage's stop rule: after this many runs in a row that fixed nothing
       * and opened no PR or issue, it stops starting sessions until
       * `klyro triage --resume`. 0 never stops.
       */
      triageStopAfter: z.number().int().min(0).max(30).default(3),
      /**
       * What the triage does with a fix to Klyro itself: "issues" opens an
       * issue in `repo` with the cause and the fix it proposes; "prs" fixes
       * it and opens a PR, from a fork when the owner cannot push to `repo`.
       */
      fixes: z.enum(["issues", "prs"]).default("issues"),
      /**
       * A track, as owner/repo#n, that the triage files its fixes to Klyro on
       * as tickets, so they go through briefs, workers and the clerk under
       * that track's switches. Null: the triage opens its own PRs.
       */
      track: z
        .string()
        .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+#[1-9][0-9]*$/, "must be owner/repo#number")
        .nullable()
        .default(null),
    })
    .prefault({}),
  memoryDigest: z
    .strictObject({
      /** Write the daily repo memory digest to reports/memory-<date>.md. */
      enabled: z.boolean().default(true),
      /** The local time, in timeZone, from which the hourly job writes the day's digest. */
      at: clockTime.default("09:00"),
      /** The activity (facts added, facts retired and new recalls) a repo needs since its last digest to be listed. */
      minActivity: z.number().int().min(1).max(1000).default(3),
    })
    .prefault({}),
  remote: z
    .strictObject({
      /** Serve Klyro to the owner's other devices over Tailscale, through `tailscale serve`. */
      enabled: z.boolean().default(false),
      /** The only Tailscale login let in, recorded by `klyro remote setup`. */
      login: z.string().min(1).nullable().default(null),
      /** The loopback port `tailscale serve` proxies to; nothing else reaches it. */
      port: z.number().int().min(1024).max(65535).default(6780),
      /** The HTTPS port `klyro remote setup` uses when 443 is taken in the owner's own serve config. */
      httpsPort: z.number().int().min(1).max(65535).default(8443),
      /**
       * Serve the whole portal over Tailscale, not only Decisions and Sessions:
       * every localhost route, the actions and the web terminal, to the same
       * login on an untagged device. Registering or replacing the local passkey,
       * enrollment codes and the local passkey challenges stay on the localhost
       * page, and an action that needs the local passkey is refused remotely
       * once one is registered.
       */
      full: z.boolean().default(false),
    })
    .prefault({}),
  qualityGate: z
    .strictObject({
      /**
       * Scanners whose absence keeps klyro/security from passing. A scanner
       * left out of this list may be missing: the gap is written in the
       * status and the PR body instead.
       */
      requiredScanners: z.array(z.enum(["gitleaks", "osv-scanner", "semgrep"])).default(["gitleaks"]),
      /** The ruleset `klyro check scan` passes to semgrep as --config. `auto` needs semgrep's metrics on, so it is not the default. */
      semgrepConfig: z.string().min(1).default("p/default"),
    })
    .prefault({}),
  github: z
    .strictObject({
      /** Pause between two GitHub searches, so bursts stay under the search limit. */
      searchSpacingMs: z.number().int().min(0).max(60_000).default(2_000),
      /**
       * Below this share of the owner's GraphQL or core budget, in percent,
       * Klyro slows its own reads until the budget resets
       * (src/github/budget-guard.ts). 0 turns the guard off.
       */
      budgetGuardPercent: z.number().int().min(0).max(MAX_GUARD_PERCENT).default(DEFAULT_GUARD_PERCENT),
      /**
       * Repos, as owner/repo, whose default branch someone may bypass because
       * the owner chose so: `klyro doctor` names the bypass without a warning.
       * Every other gap in the branch's rules still warns.
       */
      acceptedBypass: z.array(z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, "must be owner/repo")).default([]),
      /**
       * The owner's own Klyro GitHub App. With its numeric App id set, the clerk
       * also counts that App's newest check run on a PR's head for each quality
       * gate context, and the run then decides alone (SPEC "Quality gate").
       * Only for an App whose private key no workflow a PR's branch can change
       * can read (never an Actions secret): such a workflow could post passing runs.
       */
      checksApp: z
        .strictObject({
          id: z
            .number()
            .int()
            .positive()
            // GitHub Actions' own App: a PR's workflow could post its runs, so it can never be the trusted App.
            .refine((id) => id !== GITHUB_ACTIONS_APP_ID, "must be your own Klyro GitHub App's id, not GitHub Actions' (15368)")
            .nullable()
            .default(null),
        })
        .prefault({}),
    })
    .prefault({}),
  providers: z
    .strictObject({
      /** The tracker every track lives in. */
      tracker: providerId().default("github"),
      /** The code host of every repo not in `repoCodeHosts`. */
      codeHost: providerId().default("github"),
      /** A repo's own code host, keyed by lowercase owner/repo, so one track may hold repos on different code hosts. */
      repoCodeHosts: z
        .record(z.string().regex(/^[a-z0-9-]+\/[a-z0-9._-]+$/), providerId(), {
          error: (issue) => (issue.code === "invalid_key" ? "must be owner/repo in lowercase, such as klyro-sh/klyro" : undefined),
        })
        .default({}),
    })
    .prefault({}),
  watchdog: z
    .strictObject({
      /** Let the clerk fix a stall by itself: one message to a worker idle on a review that asks for changes, and one restart with its conversation of a worker stalled on an API error after its retries. Off: it only reports. */
      autoFix: z.boolean().default(true),
      /** How long a session must stay stalled, or a track short of startable tickets, before the clerk acts. */
      thresholdMinutes: z.number().int().min(5).max(240).default(15),
      /** At most this many automatic fixes for one session in any 60 minutes: a message counts the session's earlier messages, a restart its earlier messages and restarts. */
      capPerHour: z.number().int().min(1).max(6).default(1),
      /** After this many automatic messages that did not clear the cause, or this many restarts of one session in the fix log, raise it to the owner and stop. */
      stopAfter: z.number().int().min(1).max(10).default(2),
    })
    .prefault({}),
  janitor: z
    .strictObject({
      /**
       * Clean up after workers: worktrees, `klyro/*` branches of merged or
       * closed tickets, per-session files and the Docker resources workers
       * made. Uncommitted or unpushed work is never removed, only reported.
       */
      enabled: z.boolean().default(true),
      /** The clerk's run sweeps at most this often; `klyro janitor run` sweeps at once. */
      intervalMinutes: z.number().int().min(10).max(24 * 60).default(60),
      /** Remove the Docker containers, networks, volumes and images Klyro's workers made. */
      docker: z.boolean().default(true),
      /** A kept worktree (uncommitted or unpushed work) untouched this many days is reported to its track's manager. */
      reportKeptAfterDays: z.number().int().min(1).max(365).default(7),
      /** The Now page warns when kept worktrees take more than this many GB. */
      warnGb: z.number().min(1).max(10_000).default(20),
      /**
       * Git-ignored folders and files a worktree may hold and still be removed:
       * dependencies, builds and caches that come back from the repo. Names
       * match a path segment; `*.ext` matches a file name's end. Any other
       * ignored file (`.env`, `*.db`, `*.sqlite`...) keeps the worktree.
       */
      disposableIgnored: z
        .array(z.string().min(1))
        .default([
          "node_modules", "dist", "build", "out", ".next", ".nuxt", "target", ".venv", "venv", "__pycache__", "coverage",
          ".turbo", ".cache", ".parcel-cache", ".pytest_cache", ".mypy_cache", ".gradle", ".DS_Store", ".eslintcache",
          "*.log", "*.tsbuildinfo", "*.pyc",
        ]),
    })
    .prefault({}),
  updates: z
    .strictObject({
      /**
       * Update Klyro on its own: a job checks the clone's tracked branch and,
       * when the clone is behind, runs the same update as `klyro update`, with
       * no owner and no model. Code merged to that branch is built and run
       * unattended, so it is off by default and signed to turn on from the page.
       */
      auto: z.boolean().default(false),
      /** How often auto update checks the tracked branch. The job ticks every `AUTO_TICK_MINUTES` (src/web/shared.ts), so the check runs at the first tick after this. */
      intervalMinutes: z.number().int().min(10).max(24 * 60).default(30),
    })
    .prefault({}),
});

export type KlyroConfig = z.infer<typeof configSchema>;

/**
 * The config file as written: only the settings the owner set. Defaults are
 * never written into it, so a changed default, or the machine's own time
 * zone, still applies to every setting left unset.
 */
export type RawConfig = Record<string, unknown>;

export class ConfigError extends Error {
  constructor(
    readonly file: string,
    detail: string,
  ) {
    super(`${file}: ${detail}`);
    this.name = "ConfigError";
  }
}

export interface LoadedConfig {
  /** Settings in use, defaults filled in. */
  readonly config: KlyroConfig;
  /** What the file holds. */
  readonly raw: RawConfig;
  /** False when no config file exists yet and the defaults are in use. */
  readonly exists: boolean;
}

export async function loadConfig(file: string): Promise<LoadedConfig> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return { config: parseConfig({}, file), raw: {}, exists: false };
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(file, `not valid JSON (${(error as Error).message})`);
  }
  if (!isPlainObject(raw)) throw new ConfigError(file, "must hold a JSON object");
  return { config: parseConfig(raw, file), raw, exists: true };
}

export function parseConfig(raw: unknown, file = "config"): KlyroConfig {
  // zod drops an own `__proto__` record key without an error, so refuse one anywhere first.
  const protoAt = findProtoKey(raw, "config");
  if (protoAt !== undefined) throw new ConfigError(file, `${protoAt} holds a "__proto__" key, which no setting may use`);
  const result = configSchema.safeParse(raw);
  if (!result.success) throw new ConfigError(file, `\n${z.prettifyError(result.error)}`);
  return result.data;
}

/**
 * The dotted path of the first object in `value` that holds an own
 * `__proto__` key (an array item as its index), or undefined when none does.
 */
function findProtoKey(value: unknown, path: string): string | undefined {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findProtoKey(item, `${path}.${index}`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isPlainObject(value)) return undefined;
  if (Object.hasOwn(value, "__proto__")) return path;
  for (const key of Object.keys(value)) {
    const found = findProtoKey(value[key], path === "config" ? key : `${path}.${key}`);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The distinct providers the config names, as tracker or code host, sorted. */
export function providersInUse(config: KlyroConfig): ProviderId[] {
  const { tracker, codeHost, repoCodeHosts } = config.providers;
  return [...new Set([tracker, codeHost, ...Object.values(repoCodeHosts)])].sort();
}

/** Validates `raw` and writes it, without filling in defaults. */
export async function saveConfig(file: string, raw: RawConfig): Promise<void> {
  parseConfig(raw, file);
  await ensurePrivateDir(dirname(file));
  await writeFileAtomic(file, `${JSON.stringify(raw, null, 2)}\n`);
}

/**
 * Returns a copy of `raw` with the setting at a dotted key path set, after
 * checking that the result is valid. `value` is parsed as JSON when it parses,
 * otherwise it is taken as text, so `set maxWorkingSessions 4` and
 * `set timeZone Europe/Sofia` both work.
 */
export function setConfigValue(raw: RawConfig, keyPath: string, value: string): RawConfig {
  const keys = keyPath.split(".");
  if (keys.some((key) => key === "" || key === "__proto__" || key === "constructor" || key === "prototype")) {
    throw new ConfigError("config", `"${keyPath}" is not a valid key`);
  }
  // A key is a setting when the full config, defaults included, has it.
  getConfigValue(parseConfig({}), keyPath);

  const copy = structuredClone(raw);
  let node: RawConfig = copy;
  for (const key of keys.slice(0, -1)) {
    const next = node[key];
    if (next === undefined || next === null) {
      node[key] = {};
    } else if (!isPlainObject(next)) {
      throw new ConfigError("config", `"${keyPath}" is not a setting`);
    }
    node = node[key] as RawConfig;
  }
  node[keys.at(-1) as string] = parseValue(value);
  parseConfig(copy);
  return copy;
}

export function getConfigValue(config: KlyroConfig, keyPath: string): unknown {
  let node: unknown = config;
  for (const key of keyPath.split(".")) {
    if (!isPlainObject(node) || !Object.hasOwn(node, key)) {
      throw new ConfigError("config", `"${keyPath}" is not a setting`);
    }
    node = node[key];
  }
  return node;
}

function parseValue(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function isPlainObject(value: unknown): value is RawConfig {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
