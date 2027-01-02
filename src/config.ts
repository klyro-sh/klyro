import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "./fsutil.js";
import { DEFAULT_GUARD_PERCENT, MAX_GUARD_PERCENT } from "./github/budget-guard-limits.js";
import { MAPPING_FIELDS, mappingSchema } from "./linear/config.js";
import { CLOCK_TIME, HOST_ENTRY, isRepoName, REPO_NAME, RESERVED_KEYS, RUNTIME_ID } from "./patterns.js";
import { PROVIDER_IDS, REPO_KEY, TRACKER_IDS, type TrackerId } from "./refs.js";
import { catalogProblem, configRuntimeOf, inboxBlindPickRuntime, READ_ONLY_HELPERS, type ReadOnlyHelperName, ROLE_CAPABILITY_DEFAULTS } from "./runtimes/catalog.js";
import { CLAUDE_CODE_CATALOG, CLAUDE_CODE_DEFAULTS, type ClaudeCodeSettings, PERMISSION_MODES } from "./runtimes/claude-code/index.js";
import { CODEX_DEFAULT_COMMAND, type CodexSettings, LOCAL_MODEL_SETTINGS } from "./runtimes/codex/index.js";
import { LOCAL_PI_SETTINGS, type LocalPiSettings } from "./runtimes/local-pi/index.js";
import { OPENCODE_DEFAULT_COMMAND, OPENCODE_PROVIDER, type OpenCodeSettings } from "./runtimes/opencode/settings.js";
import { DEFAULT_RUNTIME_ID, RUNTIME_KINDS } from "./runtimes/types.js";
import { REMOTE_CONTROL, type RemoteControl, RUNNER_TICK_MINUTES, UPDATE_CHANNELS, type UpdateChannel } from "./web/shared.js";
import { GITHUB_ACTIONS_APP_ID, GITHUB_ACTIONS_APP_REFUSED } from "./web/shared-settings-help.js";

const clockTime = z
  .string()
  .regex(CLOCK_TIME, "must be a 24-hour time such as 23:00");

const timeZone = z.string().refine(isValidTimeZone, "must be an IANA time zone such as Europe/Sofia");

export { PERMISSION_MODES };
/** Claude Code's effort levels; a role's runtime decides which levels it takes (src/runtimes/catalog.ts). */
export const EFFORT_LEVELS = CLAUDE_CODE_CATALOG.effortLevels;
/** Claude Code's helper-agent models (src/roles.ts); a role's runtime decides which it takes. */
export const AGENT_MODELS = CLAUDE_CODE_CATALOG.models;

/**
 * A model or effort name. Only these characters, so a value never holds a
 * newline or other text that could add keys to a helper agent's frontmatter
 * (src/roles.ts `rewriteAgent`); parseConfig checks it against the role's runtime.
 */
const catalogName = () => z.string().regex(/^[A-Za-z0-9._-]+$/, "must be letters, digits, ., _ or - only");

/** A runtime id a role, a helper agent or the blind pick names; parseConfig checks that it resolves. */
const runtimeIdSetting = () => z.string().min(1).nullable().default(null);
const modelSetting = () => z.string().min(1).nullable().default(null);
const effortSetting = () => catalogName().nullable().default(null);

/** The keys every session role has, shared by `roleSettings` and the worker's `workerSettings`. */
const roleShape = (defaults: { autoCompactPercent: number | null; remoteControl: RemoteControl }) => ({
  /** The runtime id the role runs on; null uses `defaultRuntime` (the triage: the manager's). */
  runtime: runtimeIdSetting(),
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
    ...roleShape(ROLE_CAPABILITY_DEFAULTS.worker),
    small: z.strictObject({ model: modelSetting(), effort: effortSetting() }).prefault({}),
    /**
     * Lets a worker run on a runtime that is only a preview for it
     * (`AgentRuntime.workerPreview`); on is looser. Only the owner changes it (src/owner-only.ts).
     */
    allowPreviewRuntime: z.boolean().default(false),
  })
  .prefault({});

/** One runtime id per read-only helper agent, each a named key, so another helper's name is not a setting. */
const agentRuntimes = z
  .strictObject(Object.fromEntries(READ_ONLY_HELPERS.map((name) => [name, runtimeIdSetting()])) as Record<ReadOnlyHelperName, ReturnType<typeof runtimeIdSetting>>)
  .prefault({});

export { RUNTIME_ID };

/**
 * A `runtimes.<id>` entry: a kind Klyro has and that kind's settings, each
 * optional with no default, so a setting counts as set only when the file has it.
 */
const runtimeEntry = z.strictObject({
  kind: z.enum(RUNTIME_KINDS, { error: () => `must be a runtime kind Klyro has: ${RUNTIME_KINDS.join(", ")}` }),
  /** The CLI to run; a name on PATH or an absolute path. */
  command: z.string().min(1).optional(),
  /** Passed as `--permission-mode`; null leaves Claude Code's own default. */
  permissionMode: z.enum(PERMISSION_MODES).nullable().optional(),
  /** Load Klyro's Claude Code plugin (rules, playbooks, guards) into every session. */
  plugin: z.boolean().optional(),
  /** A `local-pi` runtime's server and model, its only setting; no other kind takes it. */
  local: LOCAL_PI_SETTINGS.optional(),
  /** A `codex` runtime's model server on this machine; no other kind takes it. */
  localModel: LOCAL_MODEL_SETTINGS.optional(),
  /** An `opencode` runtime's provider, model and the name of its key; no other kind takes it. */
  provider: OPENCODE_PROVIDER.optional(),
});

/** A provider id: only one Klyro has passes, so an unknown id never reaches a provider lookup. */
const providerId = <const T extends readonly [string, ...string[]]>(ids: T) => z.enum(ids, { error: () => `must be a provider Klyro has: ${ids.join(", ")}` });

export const configSchema = z.strictObject({
  version: z.literal(1).default(1),
  /** The runtime id every role that names none runs on. */
  defaultRuntime: z.string().min(1).default(DEFAULT_RUNTIME_ID),
  /** Configured runtimes by id; the id `claude-code` exists without an entry. */
  runtimes: z
    .record(z.string().regex(RUNTIME_ID), runtimeEntry, {
      error: (issue) => (issue.code === "invalid_key" ? "must be a runtime id: a lowercase letter, then up to 31 lowercase letters, digits or -" : undefined),
    })
    .superRefine((entries, ctx) => {
      for (const [id, entry] of Object.entries(entries)) {
        // parseConfig checks a local-pi and an opencode entry (`localPiProblem`, `openCodeProblem`).
        if (entry.kind !== "codex") continue;
        if (id === DEFAULT_RUNTIME_ID) ctx.addIssue({ code: "custom", path: [id, "kind"], message: `the id ${id} is Claude Code's; give a ${entry.kind} runtime another id` });
        for (const key of ["permissionMode", "plugin"] as const) {
          if (entry[key] !== undefined) ctx.addIssue({ code: "custom", path: [id, key], message: `a ${entry.kind} runtime has no ${key} setting; remove it` });
        }
      }
    })
    .default({}),
  /** IANA time zone for away hours and daily jobs. Defaults to the machine's. */
  timeZone: timeZone.default(() => systemTimeZone()),
  /** Most worker sessions working at once, across all tracks. */
  maxWorkingSessions: z.number().int().min(1).max(20).default(3),
  /** When set, sessions route questions to the inbox in this window. */
  awayHours: z.strictObject({ start: clockTime, end: clockTime }).nullable().default(null),
  /**
   * Globs of files, relative to a repo's top folder, whose change the clerk
   * always asks you about before it merges, in every repo. They add to the
   * built-in list (src/pipeline/sensitive-paths.ts) and never remove from it; `gates.sensitiveExcept` does.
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
  /**
   * The owner-decision gates for every track; a track's own switch of the same
   * name, where there is one, overrides it. Only the owner changes them (src/owner-only.ts).
   */
  gates: z
    .strictObject({
      /** Merge green and approved PRs without asking; on is looser. */
      autoMerge: z.boolean().default(false),
      /** Name the dependencies a PR adds or changes when asking about it; the sensitive-path gate asks about dependency files either way, but for those `sensitiveExcept` names. */
      holdNewDependencies: z.boolean().default(true),
      /** An "ask me first" answer needs the owner's passkey signature; off is looser. */
      requireSignature: z.boolean().default(true),
      /**
       * `auto`: the clerk accepts a `ships: none` result whose acceptance list
       * marks every item PASS without asking (src/pipeline/acceptance.ts);
       * looser. It has no track switch.
       */
      acceptResults: z.enum(["ask", "auto"]).default("ask"),
      /**
       * `fix`: the clerk has the worker fix a review finding the AI review
       * keeps after a contest; `ask`: it asks the owner whether to accept it
       * (src/pipeline/held-findings.ts). One the worker marked as fixed goes
       * back to the worker at both. Accepting one needs the owner's signature
       * at both, so neither is looser. It has no track switch.
       */
      upheldFindings: z.enum(["fix", "ask"]).default("fix"),
      /**
       * Globs of files on the built-in sensitive list whose change needs no
       * question (src/pipeline/sensitive-paths.ts); any entry is looser. One
       * that starts with `owner/repo:` holds for that repo only. The owner's
       * own `sensitivePaths` win over it. It has no track switch.
       */
      sensitiveExcept: z
        .array(
          z
            .string()
            .max(200)
            // The page checks an entry the same way (web/src/views/settings/validate.ts).
            .refine((entry) => !/^(?:[A-Za-z0-9-]+\/[A-Za-z0-9._-]+:)?(?:\.{0,2}\/|$)/.test(entry), "must be a glob relative to the repo's top folder, with no leading /, ./ or ../, and may start with owner/repo: to hold for that repo only"),
        )
        .max(200)
        .default([]),
      /**
       * `decide`: a track's manager decides whether to message someone other
       * than the owner and Klyro's sessions without asking the owner; looser.
       * Each use is recorded, and workers and triage still ask. It has no track switch.
       */
      messagePeople: z.enum(["ask", "decide"]).default("ask"),
      /**
       * `decide`: a track's manager decides whether to change a public contract
       * in a way that breaks existing users without asking the owner; looser.
       * Each use is recorded, and workers and triage still ask. It has no track switch.
       */
      breakingChanges: z.enum(["ask", "decide"]).default("ask"),
      /**
       * Repositories, `owner/repo` in lower case, whose new worker folders the
       * clerk trusts without asking (src/pipeline/trust.ts), for workers on
       * Claude Code and on Codex CLI; any entry is looser. The owner's own
       * answer about a repository (`klyro repo-trust ask`) wins over it. It
       * has no track switch.
       */
      folderTrust: z
        .array(z.string().refine((repo) => isRepoName(repo) && repo === repo.toLowerCase(), "must be owner/repo in lower case"))
        .max(100)
        .refine((repos) => new Set(repos).size === repos.length, "lists a repository twice")
        .default([]),
    })
    .prefault({}),
  sessions: z
    .strictObject({
      /** Read for compatibility: `runtimes.claude-code.command` (LEGACY_RUNTIME_KEYS). */
      claude: z.string().min(1).optional(),
      /** Read for compatibility: `runtimes.claude-code.permissionMode`. */
      permissionMode: z.enum(PERMISSION_MODES).nullable().optional(),
      /** Read for compatibility: `runtimes.claude-code.plugin`. */
      plugin: z.boolean().optional(),
      manager: roleSettings(ROLE_CAPABILITY_DEFAULTS.manager),
      worker: workerSettings,
      /** The daily triage session; a model or effort left unset uses the manager's, the other two keys never do. */
      triage: roleSettings(ROLE_CAPABILITY_DEFAULTS.triage),
      /** The track author's session, which Klyro cannot start yet (klyro-sh/klyro#811); a model or effort left unset is its runtime's default, never the manager's. */
      "track-author": roleSettings(ROLE_CAPABILITY_DEFAULTS["track-author"]),
      /**
       * A model per helper agent (`plugin/agents/<name>.md`), replacing its
       * frontmatter's; an agent left out keeps the shipped one (src/roles.ts).
       */
      agents: z.record(z.string().regex(/^klyro-[a-z0-9-]+$/, "must be a Klyro helper agent such as klyro-lookup"), catalogName()).default({}),
      /**
       * The runtime id a read-only helper agent runs on; null runs it in the
       * session that calls it. Bound to another runtime than its session's, it
       * runs as its own process, `klyro helper` (src/helper.ts).
       */
      agentRuntimes,
      sandbox: z
        .strictObject({
          /**
           * Start each session with Klyro's own security settings: deny rules
           * for credentials and Klyro's secrets, and for workers the runtime's
           * OS sandbox with a network allowlist (src/sessions/sandbox.ts).
           */
          enabled: z.boolean().default(true),
          /**
           * What a worker does where the runtime's OS sandbox cannot run (Linux
           * without bubblewrap or socat): "refuse" starts no worker; "guard-only"
           * starts it with the deny rules and the plugin's guard but no OS
           * sandbox, except on Codex, where no worker starts without one.
           */
          whenUnavailable: z.enum(["refuse", "guard-only"]).default("refuse"),
          /** More folders a worker's sandboxed commands may write to, beside its worktree, temp and the package caches. */
          writable: z.array(z.string().min(1)).default([]),
        })
        .prefault({}),
      network: z
        .strictObject({
          /** More hosts a worker's sandboxed commands may reach, beside GitHub and the package registries; `*.example.com` covers subdomains. */
          allow: z.array(z.string().regex(HOST_ENTRY, "must be a host such as example.com or *.example.com")).default([]),
          /**
           * Send the network of a worker's sandboxed commands through Klyro's own
           * egress proxy (src/egress), which allows the same hosts. `klyro install`
           * runs it as a job while this is on.
           */
          egressProxy: z.boolean().default(false),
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
      /** The runtime id of the blind pick; null uses `defaultRuntime`. */
      blindPickRuntime: runtimeIdSetting(),
    })
    .prefault({}),
  snapshots: z
    .strictObject({
      /** Where daily snapshots go: an absolute path outside Klyro's own folders. Unset: ~/klyro-snapshots. */
      // A pattern, not a refine: zod's JSON schema of a refined nullable string is one the settings page's field list cannot read.
      dir: z.string().regex(/^\//, "must be an absolute path").nullable().default(null),
      /** How many days of snapshots to keep. */
      keepDays: z.number().int().min(1).max(365).default(14),
    })
    .prefault({}),
  selfImprovement: z
    .strictObject({
      /** Run the daily friction triage and the weekly scorecard. */
      enabled: z.boolean().default(true),
      /** The Klyro repository the triage sends fixes to, as owner/repo; usually your own fork or clone's origin. */
      repo: z.string().regex(REPO_NAME, "must be owner/repo").default("klyro-sh/klyro"),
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
       * Merge the triage's own pull requests without asking once they are ready
       * (src/pipeline/triage-changes.ts); on is looser. No track's switch and no
       * gate changes it, and only the owner sets it (src/owner-only.ts).
       */
      autoMerge: z.boolean().default(false),
      /**
       * An answer to the merge question about one of them counts only with the
       * owner's signature; off is looser. One from another device is signed
       * either way (src/decisions/inbox.ts). No track's switch and no gate
       * changes it, and only the owner sets it.
       */
      requireSignature: z.boolean().default(true),
      /**
       * One of them needs a passed `klyro/security` and `klyro/review` on its
       * head; off is looser. No track's switch and no gate changes it, and
       * only the owner sets it.
       */
      qualityGate: z.boolean().default(true),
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
  push: z
    .strictObject({
      /** Send a push to the owner's phones for each new decision but a merge's. */
      decisions: z.boolean().default(true),
      /** The same for each merge that asks for the owner's approval. */
      merges: z.boolean().default(true),
      /** The same for each question of a worker. */
      questions: z.boolean().default(true),
      /** The same for each failed CI run on a ticket. */
      failedChecks: z.boolean().default(true),
      /** Send nothing inside awayHours, and one push for all that still waits after them. */
      quietHours: z.boolean().default(false),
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
       * Serve the whole portal over Tailscale, not only Decisions, Sessions, More and the OAuth approval page:
       * every localhost route, the actions and the web terminal, to the same
       * login on an untagged device. Registering or replacing the local passkey,
       * enrollment codes and the local passkey challenges stay on the localhost
       * page. Once a local passkey is registered, what it guards there is signed
       * over Tailscale with the device's own passkey, except what stays on the
       * Mac (configStaysOnMac in src/web/shared-admin.ts, and remote setup).
       */
      full: z.boolean().default(false),
    })
    .prefault({}),
  identity: z
    .strictObject({
      /**
       * Ask for the owner's passkey on the localhost and Tailscale pages: every API call but
       * the sign-in and registration routes, and the web terminal, then needs a
       * session token (SPEC "Identity"). On unless the owner turned it off.
       * `signInConfig` in src/context.ts reads it.
       */
      signIn: z.boolean().default(true),
    })
    .prefault({}),
  qualityGate: z
    .strictObject({
      /**
       * Scanners whose absence keeps klyro/security from passing. A scanner
       * left out of this list may be missing: the gap is written in the
       * status and the PR body instead.
       */
      requiredScanners: z.array(z.enum(["gitleaks", "osv-scanner", "semgrep", "cve-lite"])).default(["gitleaks"]),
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
      acceptedBypass: z.array(z.string().regex(REPO_NAME, "must be owner/repo")).default([]),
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
            .refine((id) => id !== GITHUB_ACTIONS_APP_ID, GITHUB_ACTIONS_APP_REFUSED)
            .nullable()
            .default(null),
        })
        .prefault({}),
    })
    .prefault({}),
  providers: z
    .strictObject({
      /** `linear` turns on Linear tracks beside GitHub ones. A track's own ref says which tracker it is in. */
      tracker: providerId(TRACKER_IDS).default("github"),
      linear: mappingSchema.nullable().default(null),
      /** The code host of every repo not in `repoCodeHosts`. */
      codeHost: providerId(PROVIDER_IDS).default("github"),
      /** A repo's own code host, keyed by lowercase owner/repo, so one track may hold repos on different code hosts. */
      repoCodeHosts: z
        .record(z.string().regex(REPO_KEY), providerId(PROVIDER_IDS), {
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
       * It also closes old findings (`findingDays`).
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
      /** Close an open finding only one session saw, once none has reported it again for this many days; 0 never closes one. */
      findingDays: z.number().int().min(0).max(365).default(30),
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
          ".zuke", ".dart_tool", "*.log", "*.tsbuildinfo", "*.pyc",
        ]),
    })
    .prefault({}),
  runner: z
    .strictObject({
      /** How often the scheduled runner looks for tickets to start. The job ticks every `RUNNER_TICK_MINUTES` (src/web/shared.ts), so a run starts at the first tick after this. */
      intervalMinutes: z.number().int().min(RUNNER_TICK_MINUTES).max(60).default(15),
    })
    .prefault({}),
  updates: z
    .strictObject({
      /**
       * What every update moves to: `branch`, the commit the clone's tracked
       * branch points at, or `release`, the newest release tag signed by a key
       * the installed commit lists (src/release.ts). Signed from the page,
       * since on `branch` no signature is checked.
       */
      channel: z.enum(UPDATE_CHANNELS).default("release"),
      /**
       * Update Klyro on its own: a job looks for what `channel` offers and,
       * when there is something new, runs the same update as `klyro update`,
       * with no owner and no model. That code is built and run unattended, so
       * it is off by default and signed to turn on from the page.
       */
      auto: z.boolean().default(false),
      /** How often auto update checks for something new. The job ticks every `AUTO_TICK_MINUTES` (src/web/shared.ts), so the check runs at the first tick after this. */
      intervalMinutes: z.number().int().min(10).max(24 * 60).default(30),
    })
    .prefault({}),
  lookout: z
    .strictObject({
      /** Ask a model, on the blind pick's runtime, for the likely cause of a signal that is new or got worse (src/pipeline/lookout.ts). */
      enabled: z.boolean().default(false),
    })
    .prefault({}),
  releaseReminder: z
    .strictObject({
      /** The repository whose releases the owner cuts, as owner/repo: the daily job reminds them in the Inbox when one is due. Null: no reminder. */
      repo: z.string().regex(REPO_NAME, "must be owner/repo").nullable().default(null),
      /** How many days after the last release the next one is due, once something has merged. */
      afterDays: z.number().int().min(1).max(365).default(14),
      /**
       * While a release is due whose version is not on main, open the pull
       * request that sets it, from a new branch. It writes to the code host in
       * the owner's name, so it is off by default and signed to change from the
       * page. Klyro never merges it. It does nothing while `repo` is null.
       */
      versionPullRequest: z.boolean().default(false),
    })
    .prefault({}),
});

export type KlyroConfig = z.infer<typeof configSchema>;

/** The gates of the `gates` section that are also track switches. */
export const GATE_NAMES = ["autoMerge", "holdNewDependencies", "requireSignature"] as const;
export type GateName = (typeof GATE_NAMES)[number];

/** The gates of the `gates` section with no track switch: they hold for every track. */
export const GLOBAL_GATE_NAMES = ["acceptResults", "upheldFindings", "sensitiveExcept", "messagePeople", "breakingChanges", "folderTrust"] as const;
export type GlobalGateName = (typeof GLOBAL_GATE_NAMES)[number];

/** The `askFirst` items a manager may decide itself, each with the gate that lets it. Every other item always asks. */
export const ASK_FIRST_GATES = { "message-people": "messagePeople", "breaking-changes": "breakingChanges" } as const;
export type DecidableAskFirst = keyof typeof ASK_FIRST_GATES;

const DEFAULT_GATES: Readonly<KlyroConfig["gates"]> = configSchema.shape.gates.parse(undefined);

/** Whether a gate set to `value` lets more go ahead than its default does. Never for `upheldFindings`: neither of its values lets anything go ahead that needs the owner. */
export function gateLooser<N extends GateName | GlobalGateName>(name: N, value: KlyroConfig["gates"][N]): boolean {
  return name !== "upheldFindings" && !isDeepStrictEqual(value, DEFAULT_GATES[name]);
}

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

/**
 * What an update follows, read afresh. A config that cannot be read counts as
 * `release` by a rule of its own, whatever the default is, so a broken file never
 * drops the check of a signature; `problem` then says why it cannot be read.
 */
export async function readUpdateChannel(file: string): Promise<{ readonly channel: UpdateChannel; readonly problem?: string }> {
  try {
    return { channel: (await loadConfig(file)).config.updates.channel };
  } catch (error) {
    return { channel: "release", problem: error instanceof Error ? error.message : String(error) };
  }
}

/** Reads `gates` afresh on each call. A config that cannot be read gives the defaults, so it never loosens a gate; `klyro doctor`'s config check fails with the reason. */
export function gatesReader(file: string): () => Promise<KlyroConfig["gates"]> {
  return async () => {
    try {
      return (await loadConfig(file)).config.gates;
    } catch {
      return { ...DEFAULT_GATES };
    }
  };
}

/** Whether this machine updates itself from the branch: it then installs what is merged by itself, with no release the owner signed in between. */
export const updatesFromBranch = ({ updates }: Pick<KlyroConfig, "updates">): boolean => updates.auto && updates.channel === "branch";

/** What decides when a pull request of the triage is ready, whether it then merges without asking, and which answer about it counts, from one read of the config. */
export interface TriageMergeRules {
  /** `selfImprovement.autoMerge`. */
  readonly autoMerge: boolean;
  /** While this holds, each one asks (`updatesFromBranch`). */
  readonly updatesFromBranch: boolean;
  /** `selfImprovement.requireSignature`. */
  readonly requireSignature: boolean;
  /** `selfImprovement.qualityGate`. */
  readonly qualityGate: boolean;
  /** Whether these come from the config, and not from `STRICT_TRIAGE_MERGE_RULES` because it could not be read. */
  readonly configRead: boolean;
}

/** The rules when the config cannot be read, or nothing reads it: the clerk asks, only a signed answer counts, and the quality gate is needed. */
export const STRICT_TRIAGE_MERGE_RULES: TriageMergeRules = { autoMerge: false, updatesFromBranch: true, requireSignature: true, qualityGate: true, configRead: false };

/** Reads the rules afresh on each call, in one load. */
export function triageMergeRulesReader(file: string): () => Promise<TriageMergeRules> {
  return async () => {
    try {
      const { config } = await loadConfig(file);
      const { autoMerge, requireSignature, qualityGate } = config.selfImprovement;
      return { autoMerge, updatesFromBranch: updatesFromBranch(config), requireSignature, qualityGate, configRead: true };
    } catch {
      return STRICT_TRIAGE_MERGE_RULES;
    }
  };
}

export function parseConfig(written: unknown, file = "config"): KlyroConfig {
  const raw = withoutTriageTrack(written);
  // zod drops an own `__proto__` record key without an error, so refuse one anywhere first.
  const protoAt = findProtoKey(raw, "config");
  if (protoAt !== undefined) throw new ConfigError(file, `${protoAt} holds a "__proto__" key, which no setting may use`);
  const result = configSchema.safeParse(raw);
  if (!result.success) throw new ConfigError(file, `\n${z.prettifyError(result.error)}`);
  const config = result.data;
  if (config.providers.tracker === "linear" && !config.providers.linear) throw new ConfigError(file, `tracker "linear" needs ${MAPPING_FIELDS}`);
  const problem = localModelProblem(config) ?? localPiProblem(config) ?? openCodeProblem(config) ?? legacyConflict(config) ?? unknownRuntime(config) ?? catalogProblem({ ...config, runtimeOf: configRuntimeOf(config) });
  if (problem !== undefined) throw new ConfigError(file, problem);
  return config;
}

/** What `setConfigValue` says of the triage's track, a setting that is gone. */
const TRIAGE_TRACK_GONE =
  "selfImprovement.track is no longer a setting: the triage opens issues or pull requests, and Klyro merges its pull requests once you said yes in the Inbox. The key in your config file does nothing; you can take it out.";

/**
 * `raw` without the key `track` of `selfImprovement`, whatever its value, so a
 * file from before the setting went away still loads. `raw` itself keeps it,
 * so a save for another reason leaves it in the file, for an older Klyro.
 */
function withoutTriageTrack(raw: unknown): unknown {
  if (!isPlainObject(raw) || !isPlainObject(raw.selfImprovement) || !Object.hasOwn(raw.selfImprovement, "track")) return raw;
  const { track: _gone, ...selfImprovement } = raw.selfImprovement;
  return { ...raw, selfImprovement };
}

/** Whether the change sets the triage's track, alone or in the whole of `selfImprovement`. */
function setsTriageTrack(keyPath: string, value: string): boolean {
  if (keyPath === "selfImprovement.track") return true;
  if (keyPath !== "selfImprovement") return false;
  const group = parseValue(value);
  return isPlainObject(group) && Object.hasOwn(group, "track");
}

/** Why a `localModel` is on the wrong kind, or what runs on it names another model, or undefined. */
function localModelProblem(config: KlyroConfig): string | undefined {
  for (const [id, { kind, localModel }] of Object.entries(config.runtimes)) {
    if (localModel === undefined) continue;
    if (kind !== "codex") return `runtimes.${id}.localModel: only a codex runtime takes it`;
    const { model } = localModel;
    const { blindPickModel } = config.inbox;
    if (inboxBlindPickRuntime(config) === id && blindPickModel !== null && blindPickModel !== model) {
      return `inbox.blindPickModel: it must match ${id}'s model, ${model}, or be null`;
    }
    const helper = helperModelProblem(config, id, model);
    if (helper !== undefined) return helper;
  }
  return undefined;
}

/** Why a helper bound to `id`, which runs `model` alone, names another model, or undefined. */
function helperModelProblem({ sessions: { agentRuntimes, agents } }: KlyroConfig, id: string, model: string): string | undefined {
  const helper = READ_ONLY_HELPERS.find((name) => agentRuntimes[name] === id && agents[name] !== undefined && agents[name] !== model);
  return helper === undefined ? undefined : `sessions.agents.${helper}: it must be unset, since ${id} runs only its configured model, ${model}; run \`klyro role set ${helper} model default\``;
}

/** Why a `local-pi` entry is wrong, or is named where only a session runtime may be, or undefined. */
function localPiProblem(config: KlyroConfig): string | undefined {
  for (const [id, entry] of Object.entries(config.runtimes)) {
    if (entry.kind !== "local-pi") {
      if (entry.local !== undefined) return `runtimes.${id}.local: only a local-pi runtime takes it`;
      continue;
    }
    if (id === DEFAULT_RUNTIME_ID) return `runtimes.${id}: this id is Claude Code's; give the local-pi runtime another`;
    if (entry.local === undefined) return `runtimes.${id}.local: a local-pi runtime needs its server and model`;
    const other = (["command", "permissionMode", "plugin"] as const).find((setting) => entry[setting] !== undefined);
    if (other !== undefined) return `runtimes.${id}.${other}: a local-pi runtime takes only local`;
    const misused = noSessionsProblem(config, id, entry.local.model, `${id} answers one-shot prompts only, so it cannot run sessions`);
    if (misused !== undefined) return misused;
  }
  return undefined;
}

/** Why an `opencode` entry is wrong, or is named where only a session runtime may be, or undefined. */
function openCodeProblem(config: KlyroConfig): string | undefined {
  for (const [id, entry] of Object.entries(config.runtimes)) {
    if (entry.kind !== "opencode") {
      if (entry.provider !== undefined) return `runtimes.${id}.provider: only an opencode runtime takes it`;
      continue;
    }
    if (id === DEFAULT_RUNTIME_ID) return `runtimes.${id}: this id is Claude Code's; give the opencode runtime another`;
    if (entry.provider === undefined) return `runtimes.${id}.provider: an opencode runtime needs its api, model and secret`;
    // Other kinds' checks refuse `local` and `localModel`.
    const other = (["permissionMode", "plugin"] as const).find((setting) => entry[setting] !== undefined);
    if (other !== undefined) return `runtimes.${id}.${other}: an opencode runtime takes only command and provider`;
    const misused = noSessionsProblem(config, id, entry.provider.model, `${id} cannot run sessions`) ?? helperModelProblem(config, id, entry.provider.model);
    if (misused !== undefined) return misused;
  }
  return undefined;
}

/** Why `id`, which runs no sessions and only `model`, is named for a session or with another blind pick model, or undefined. `why` says that it runs none. */
function noSessionsProblem(config: KlyroConfig, id: string, model: string, why: string): string | undefined {
  const { manager, worker, triage, "track-author": author } = config.sessions;
  if (config.defaultRuntime === id) return `defaultRuntime: ${why}`;
  const role = Object.entries({ manager, worker, triage, "track-author": author }).find(([, values]) => values.runtime === id)?.[0];
  if (role !== undefined) return `sessions.${role}.runtime: ${why}`;
  const { blindPickRuntime, blindPickModel } = config.inbox;
  if (blindPickRuntime === id && blindPickModel !== null && blindPickModel !== model) {
    return `inbox.blindPickModel: it must match ${id}'s model, ${model}, or be null`;
  }
  return undefined;
}

/**
 * The old `sessions.*` keys the `claude-code` runtime's settings replaced,
 * each with its new key. They are still read, and a file that sets one never
 * needs rewriting, but `setConfigValue` refuses them and the Settings page
 * lists no field for them.
 */
export const LEGACY_RUNTIME_KEYS: Readonly<Record<string, string>> = {
  "sessions.claude": `runtimes.${DEFAULT_RUNTIME_ID}.command`,
  "sessions.permissionMode": `runtimes.${DEFAULT_RUNTIME_ID}.permissionMode`,
  "sessions.plugin": `runtimes.${DEFAULT_RUNTIME_ID}.plugin`,
};

/** Why the file sets an old key and its new key to different values, or undefined. */
function legacyConflict(config: KlyroConfig): string | undefined {
  const entry = config.runtimes[DEFAULT_RUNTIME_ID];
  if (entry === undefined) return undefined;
  const { sessions } = config;
  const pairs: [string, unknown, unknown][] = [
    ["sessions.claude", sessions.claude, entry.command],
    ["sessions.permissionMode", sessions.permissionMode, entry.permissionMode],
    ["sessions.plugin", sessions.plugin, entry.plugin],
  ];
  for (const [old, before, now] of pairs) {
    if (now !== undefined && before !== undefined && now !== before) {
      const replacement = LEGACY_RUNTIME_KEYS[old] ?? old;
      return `${old} (${JSON.stringify(before)}) and ${replacement} (${JSON.stringify(now)}) differ; keep ${replacement} and remove ${old}`;
    }
  }
  return undefined;
}

/**
 * Removes each old `sessions.*` key whose `runtimes.claude-code` setting the
 * write now sets, so a file that still holds an old key can change the new
 * one: the new key wins, and the old one would only conflict with it. Only
 * on a write; loading never rewrites the file.
 */
function dropReplacedLegacyKeys(raw: RawConfig): void {
  const runtimes = raw.runtimes;
  const sessions = raw.sessions;
  if (!isPlainObject(runtimes) || !isPlainObject(sessions)) return;
  const entry = runtimes[DEFAULT_RUNTIME_ID];
  if (!isPlainObject(entry)) return;
  for (const [old, replacement] of Object.entries(LEGACY_RUNTIME_KEYS)) {
    const oldName = old.slice("sessions.".length);
    const setting = replacement.slice(`runtimes.${DEFAULT_RUNTIME_ID}.`.length);
    if (Object.hasOwn(entry, setting)) delete sessions[oldName];
  }
}

/** The keys whose value is a runtime's id, or null for none. */
const RUNTIME_USERS: readonly string[] = [
  "defaultRuntime",
  "sessions.manager.runtime",
  "sessions.worker.runtime",
  "sessions.triage.runtime",
  "sessions.track-author.runtime",
  "inbox.blindPickRuntime",
  ...READ_ONLY_HELPERS.map((name) => `sessions.agentRuntimes.${name}`),
];

/** Why a key names a runtime id that does not resolve, or undefined. */
function unknownRuntime(config: KlyroConfig): string | undefined {
  const ids = Object.keys(runtimeEntries(config));
  for (const key of RUNTIME_USERS) {
    const id = getConfigValue(config, key) as string | null;
    if (id !== null && !ids.includes(id)) return `${key}: unknown runtime ${JSON.stringify(id)}; configured runtimes: ${ids.join(", ")}`;
  }
  return undefined;
}

/** The first value that is not undefined; null counts as set. */
function firstSet<T>(...values: [...(T | undefined)[], T]): T {
  return values.find((value) => value !== undefined) as T;
}

/** A configured runtime's kind and its settings, resolved. */
export type RuntimeEntry =
  | ({ readonly kind: "claude-code" } & ClaudeCodeSettings)
  | ({ readonly kind: "codex" } & CodexSettings)
  | { readonly kind: "local-pi"; readonly local: LocalPiSettings }
  | ({ readonly kind: "opencode" } & OpenCodeSettings);

/**
 * Every configured runtime by id, its settings resolved: the `runtimes`
 * entry's value, else, for the id `claude-code`, the old `sessions.*` key,
 * else the built-in default. The id `claude-code` is always there.
 * src/runtimes/index.ts builds runtimes from these; nothing else reads the
 * old keys.
 */
export function runtimeEntries(config: KlyroConfig): Readonly<Record<string, RuntimeEntry>> {
  const entries: Record<string, RuntimeEntry> = {};
  const configured: KlyroConfig["runtimes"] = { [DEFAULT_RUNTIME_ID]: { kind: "claude-code" }, ...config.runtimes };
  const none: Partial<KlyroConfig["sessions"]> = {};
  for (const [id, entry] of Object.entries(configured)) {
    if (entry.kind === "codex") {
      entries[id] = { kind: entry.kind, command: entry.command ?? CODEX_DEFAULT_COMMAND, ...(entry.localModel === undefined ? {} : { localModel: entry.localModel }) };
      continue;
    }
    if (entry.kind === "local-pi") {
      // parseConfig refuses an entry without its settings.
      if (entry.local !== undefined) entries[id] = { kind: "local-pi", local: entry.local };
      continue;
    }
    if (entry.kind === "opencode") {
      // As above.
      if (entry.provider !== undefined) entries[id] = { kind: entry.kind, command: entry.command ?? OPENCODE_DEFAULT_COMMAND, provider: entry.provider };
      continue;
    }
    const legacy = id === DEFAULT_RUNTIME_ID ? config.sessions : none;
    entries[id] = {
      kind: entry.kind,
      command: entry.command ?? legacy.claude ?? CLAUDE_CODE_DEFAULTS.command,
      // Not ??: a null permission mode is a value the owner set, and must not fall through.
      permissionMode: firstSet(entry.permissionMode, legacy.permissionMode, CLAUDE_CODE_DEFAULTS.permissionMode),
      plugin: entry.plugin ?? legacy.plugin ?? CLAUDE_CODE_DEFAULTS.plugin,
    };
  }
  return entries;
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
export function providersInUse(config: KlyroConfig): TrackerId[] {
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
 * `set timeZone Europe/Sofia` both work. `runtimes.<id>` set to null removes
 * that runtime's entry.
 */
export function setConfigValue(raw: RawConfig, keyPath: string, value: string): RawConfig {
  const keys = keyPath.split(".");
  if (keys.some((key) => key === "" || RESERVED_KEYS.has(key))) {
    throw new ConfigError("config", `"${keyPath}" is not a valid key`);
  }
  const replaced = LEGACY_RUNTIME_KEYS[keyPath];
  if (replaced !== undefined) throw new ConfigError("config", `"${keyPath}" is read only for compatibility; set ${replaced} instead`);
  if (setsTriageTrack(keyPath, value)) throw new ConfigError("config", TRIAGE_TRACK_GONE);
  if (keys[0] === "runtimes" && keys.length > 1) {
    // A runtime id or one setting of it; a new id's entry is checked whole below.
    const setting = keys[2];
    if (keys.length > 3 || (setting !== undefined && !Object.hasOwn(runtimeEntry.shape, setting))) {
      throw new ConfigError("config", `"${keyPath}" is not a setting`);
    }
    if (setting === undefined && parseValue(value) === null) return withoutRuntime(raw, keys[1] as string);
  } else {
    // A key is a setting when the full config, defaults included, has it.
    getConfigValue(parseConfig({}), keyPath);
  }

  const copy = structuredClone(raw);
  let node: RawConfig = copy;
  for (const key of keys.slice(0, -1)) {
    const next = node[key];
    if (next === undefined || next === null) {
      // The id claude-code has one kind, so its entry starts with it.
      node[key] = node === copy.runtimes && key === DEFAULT_RUNTIME_ID ? { kind: "claude-code" } : {};
    } else if (!isPlainObject(next)) {
      throw new ConfigError("config", `"${keyPath}" is not a setting`);
    }
    node = node[key] as RawConfig;
  }
  node[keys.at(-1) as string] = parseValue(value);
  if (keys[0] === "runtimes") dropReplacedLegacyKeys(copy);
  parseConfig(copy);
  return copy;
}

/** The value at `keyPath` in the config file as written, or undefined where it has none. */
const rawValue = (raw: RawConfig, keyPath: string): unknown =>
  keyPath.split(".").reduce<unknown>((node, key) => (isPlainObject(node) && Object.hasOwn(node, key) ? node[key] : undefined), raw);

/** A copy of `raw` without the runtime `id`, once the result is valid: a runtime that a setting still names is refused. */
function withoutRuntime(raw: RawConfig, id: string): RawConfig {
  if (id === DEFAULT_RUNTIME_ID) throw new ConfigError("config", `runtimes.${id}: this runtime always exists, so it cannot be removed; reset its settings instead`);
  const copy = structuredClone(raw);
  const { runtimes } = copy;
  if (!isPlainObject(runtimes) || !Object.hasOwn(runtimes, id)) throw new ConfigError("config", `runtimes.${id}: no runtime has this id, so there is nothing to remove`);
  const users = RUNTIME_USERS.filter((key) => rawValue(raw, key) === id);
  if (users.length > 0) throw new ConfigError("config", `runtimes.${id}: still in use, so it was not removed; first pick another runtime in ${users.join(", ")}`);
  delete runtimes[id];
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
