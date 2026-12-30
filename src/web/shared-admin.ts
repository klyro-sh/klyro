/**
 * Types shared by the server and the web app's admin pages: Health, Improve, Activity, SBOMs,
 * and the Settings page's config rows, the config file, Passkey and Remote access.
 * Like shared.ts, this file imports only types, from files that take nothing of Node's,
 * so the browser bundle can use it.
 */

import type { WithKeyKind } from "../crypto/inventory.js";
import type { MemoryDigestRepo } from "../memory-digest-types.js";
import type { SignalKind } from "../pipeline/signal-kinds.js";
import type { TrackerId } from "../refs.js";
import type { OAuthClientKind, OAuthScopeName, RelatedLink, SettingsLogEntry } from "./shared.js";
import type { TeamMapping } from "./shared-linear-connect.js";
import type { ShownPhone } from "./shared-push.js";

export type { MemoryDigestRepo };

/** What the Health page runs with a button; each is the same code its `klyro` command runs. */
export const HEALTH_ACTIONS = ["install", "uninstall", "janitor-run", "janitor-dry-run", "janitor-status", "snapshot", "triage", "triage-resume", "scorecard"] as const;
export type HealthAction = (typeof HEALTH_ACTIONS)[number];

/** The `klyro` command each Health action runs. */
export const HEALTH_COMMANDS: Readonly<Record<HealthAction, string>> = {
  install: "klyro install",
  uninstall: "klyro uninstall",
  "janitor-run": "klyro janitor run",
  "janitor-dry-run": "klyro janitor run --dry-run",
  "janitor-status": "klyro janitor status",
  snapshot: "klyro snapshot",
  triage: "klyro triage",
  "triage-resume": "klyro triage --resume",
  scorecard: "klyro scorecard",
};

export const HEALTH_LABELS: Readonly<Record<HealthAction, string>> = {
  install: "Install the scheduled jobs",
  uninstall: "Uninstall the scheduled jobs",
  "janitor-run": "Clean up now",
  "janitor-dry-run": "Preview a clean-up",
  "janitor-status": "Last clean-up",
  snapshot: "Take a snapshot now",
  triage: "Start the triage now",
  "triage-resume": "Resume the triage",
  scorecard: "Write the scorecard now",
};

/**
 * How to fix a check that is not ok:
 * - action: a button on the Health page that runs the command;
 * - page: a link to the page that does it (Updates, Settings), and the
 *   section of it to open;
 * - command: something only the operating system or another tool can do,
 *   shown as a command to copy, with why the page cannot run it;
 * - setting: a button that changes one config key, signed where that key
 *   needs it. With `add`, `value` is a JSON list of items to add to the
 *   key's list as it is when the button is pressed, so nothing set since the
 *   check ran is lost; `command` shows the whole list as of the check.
 */
export type CheckFix =
  | { readonly kind: "setting"; readonly key: string; readonly value: string; readonly add?: boolean | undefined; readonly label: string; readonly command: string; readonly why: string }
  | { readonly kind: "action"; readonly action: HealthAction; readonly label: string; readonly command: string }
  | { readonly kind: "page"; readonly page: "/updates" | "/settings"; readonly section?: "access" | undefined; /** A setting's key: the link then leads to its own row, or to General's part Config file when it has none. */ readonly setting?: string | undefined; readonly label: string; readonly command: string }
  | { readonly kind: "command"; readonly command: string; readonly why: string };

export function actionFix(action: HealthAction, label: string = HEALTH_LABELS[action]): CheckFix {
  return { kind: "action", action, label, command: HEALTH_COMMANDS[action] };
}

export interface HealthCheck {
  readonly name: string;
  readonly status: "ok" | "warn" | "fail";
  readonly detail: string;
  readonly fixes?: readonly CheckFix[];
}

/** How a stall watchdog fix turned out (`stallFixes` in clerk.json). */
export const STALL_FIX_OUTCOMES = ["pending", "cleared", "not-cleared", "raised", "ended", "reported"] as const;
export type StallFixOutcome = (typeof STALL_FIX_OUTCOMES)[number];

/** What the stall watchdog did: the same list as the log's in src/pipeline/state.ts, which a type check in schemas-admin.ts keeps equal. */
export const STALL_FIX_ACTIONS = ["message", "report", "raise", "restart"] as const;
export type StallFixAction = (typeof STALL_FIX_ACTIONS)[number];

/** The stall causes a fix row names: the same list as STALL_CAUSES in src/pipeline/state.ts, which a type check in schemas-admin.ts keeps equal. */
export const STALL_FIX_CAUSES = [
  "folder-trust",
  "permission-prompt",
  "menu",
  "owner-error",
  "api-error",
  "usage-limit",
  "runtime-login",
  "gh-login",
  "passkey",
  "unsent-prompt",
  "review-finding",
  "ready-short",
  "unclassified",
] as const;
export type StallFixCause = (typeof STALL_FIX_CAUSES)[number];

/** The stall watchdog fixes the Health page gets, at most: as many as the log keeps (STALL_FIXES_KEPT in src/pipeline/state.ts). */
export const STALL_FIX_ROWS = 100;

/** How many days the log keeps a settled fix (STALL_FIX_RETENTION_MS in src/pipeline/state.ts), which the Health page names when it has none. */
export const STALL_FIX_DAYS = 7;

/** One entry of the stall watchdog's log: a message, report, raise or restart. The Health page groups them into rows. */
export interface StallFixRow {
  readonly at: string;
  readonly session: string;
  readonly track: string;
  readonly ticket?: string;
  /** The ticket's title, where a kept read of its track has one. */
  readonly title?: string;
  readonly pr?: string;
  /** The pull request's head commit when there is a `pr`; otherwise the time the stall began. */
  readonly head?: string;
  readonly cause: StallFixCause;
  readonly action: StallFixAction;
  readonly what: string;
  readonly outcome: StallFixOutcome;
  /** On a raise: the messages or restarts before it. */
  readonly count?: number;
}

/** The signals the Health page gets, at most. */
export const SIGNAL_ROWS = 100;

/** Something that slows work down, as the clerk's last run saw it. */
export interface SignalRow {
  readonly kind: SignalKind;
  readonly ticket: string;
  /** The ticket's title, where a kept read of its track has one. */
  readonly title?: string;
  /** The registered track the ticket is on, when it is on one. */
  readonly track?: string;
  readonly pr?: string;
  readonly count: number;
  readonly since: string;
  /** When it last got worse, if it did. */
  readonly worseAt?: string;
  /** What is slow, in one sentence. */
  readonly text: string;
}

export interface HealthView {
  readonly at: string;
  readonly checks: readonly HealthCheck[];
  /** Whether a passkey is registered: then uninstalling the jobs is signed. */
  readonly passkey: boolean;
  /** The stall watchdog's last fixes, at most STALL_FIX_ROWS, newest first. */
  readonly fixes: readonly StallFixRow[];
  /** Set when the clerk's state is there and cannot be opened: `fixes` is then empty. */
  readonly fixesUnread?: true;
  /** What slows work down, at most SIGNAL_ROWS, the one that was raised or got worse last first. */
  readonly signals: readonly SignalRow[];
  /** Set when the clerk's record of signals is there and cannot be used: `signals` is then empty. */
  readonly signalsUnread?: true;
}

/** What a Health action did: the command it ran and its output, line by line. */
export interface ActionResult {
  readonly command: string;
  readonly ok: boolean;
  readonly lines: readonly string[];
  /** Set when the action runs on in the background (install, uninstall); `GET /health/jobs` (`JobsRun`) has its output. */
  readonly started?: boolean;
}

/** The background `klyro install` or `uninstall` the page started, and its output so far. */
export interface JobsRun {
  readonly command: string;
  readonly startedAt: string;
  readonly lines: readonly string[];
}

// ---- Improve ----

export interface FrictionRow {
  readonly id: string;
  readonly at: string;
  readonly session: string;
  readonly what: string;
  readonly workaround: string;
  readonly cause: string;
  readonly status: string;
  readonly detail: string;
  /** Set once the triage handled it. */
  readonly handled?: { readonly outcome: string; readonly detail: string; readonly at: string; readonly by: string };
}

export interface TriageRunRow {
  readonly startedAt: string;
  readonly pending: number;
  readonly handled: Readonly<Record<string, number>>;
  readonly acted: number;
  readonly usage?: { readonly requests: number; readonly inputTokens: number; readonly outputTokens: number };
}

/** One open finding, as the Improve page lists it. */
export interface FindingRow {
  readonly id: string;
  readonly repo: string;
  readonly priority: string;
  /** `file` or `file:line`. */
  readonly where: string;
  readonly what: string;
  /** How many sessions reported it, and when the first and the last did. */
  readonly seen: number;
  readonly firstSeen: string;
  readonly lastSeen: string;
  /** A promotion that did not finish: its track, and its issue once one was made. */
  readonly promotion?: { readonly track: string; readonly issue?: string };
  /** The ticket whose brief took it in: nothing to promote until that one is done. */
  readonly taken?: { readonly ticket: string };
  /** The tracks Promote offers: none for a taken one, else the registered tracks of its repo, or only an unfinished promotion's track once it has an issue. */
  readonly tracks: readonly string[];
  /** What this finding links to; GET /improve always sets it. */
  readonly related?: readonly RelatedLink[];
}

export interface ImproveView {
  readonly enabled: boolean;
  readonly friction: readonly FrictionRow[];
  readonly pending: number;
  readonly runs: readonly TriageRunRow[];
  readonly triage: { readonly paused: boolean; readonly idleRuns: number; readonly stopAfter: number };
  /** The newest scorecard, as written. */
  readonly scorecard?: { readonly file: string; readonly text: string };
  /** The open findings, in `klyro finding list`'s order. */
  readonly findings: readonly FindingRow[];
  /** Why the findings, or the tracks they offer, could not be read. */
  readonly findingsError?: string;
  /** How many findings the janitor closed in the last EXPIRED_SHOWN_DAYS days; left out when none, or when findings.json could not be read. */
  readonly expired?: { readonly count: number };
}

/** The newest daily memory digest, read from `reports/memory-<date>.md`. */
export interface MemoryDigestView {
  /** `memoryDigest.enabled`. */
  readonly enabled: boolean;
  /** `memoryDigest.at`, HH:MM. */
  readonly at: string;
  /** The newest digest, when one exists and parses. */
  readonly digest?: { readonly file: string; readonly date: string; readonly repos: readonly MemoryDigestRepo[] };
  /** Why the newest digest could not be shown. */
  readonly error?: string;
}

/** One fact on the Memory page. Text a session wrote passes through `safeText`. */
export interface MemoryFactRow {
  readonly id: string;
  readonly text: string;
  /** The first writer: `seen[0]`. */
  readonly savedAt: string;
  readonly savedBy: string;
  /** The newest `seen`. */
  readonly lastSeenAt: string;
  readonly lastSeenBy: string;
  /** How many sessions saved it. */
  readonly seen: number;
  /** How often a `klyro recall` with words printed it, and when last. */
  readonly recalled?: { readonly count: number; readonly at: string };
  /** Set once `klyro forget` or the page retired it. */
  readonly retired?: { readonly at: string; readonly by: string; readonly reason: string };
  /** Set only on a live owner ruling whose passkey signature verifies: when the owner signed it. */
  readonly ruling?: { readonly at: string };
  /** Why a stored owner ruling does not verify, so the fact shows as an ordinary one. */
  readonly rulingProblem?: string;
}

/** What the owner signs on the Memory page to make a fact an owner ruling. */
export interface MemoryRulingContent {
  readonly repo: string;
  readonly id: string;
  readonly text: string;
  /** When the server issued the challenge. */
  readonly at: string;
}

/** What the owner signs on the Memory page to retire an owner ruling. */
export interface MemoryRetireContent {
  readonly repo: string;
  readonly id: string;
  readonly reason: string;
  readonly at: string;
}

/** The passkey options for one ruling, and the exact content the page shows before the prompt. */
export interface MemoryRulingChallenge {
  readonly options: Readonly<Record<string, unknown>>;
  readonly ruling: MemoryRulingContent;
}

/** The passkey options for retiring one ruling, and the content the page shows before the prompt. */
export interface MemoryRetireChallenge {
  readonly options: Readonly<Record<string, unknown>>;
  readonly retire: MemoryRetireContent;
}

/** What storing a ruling did. */
export interface MemoryRulingResult {
  readonly id: string;
  readonly text: string;
}

/** A repo with a memory file: its live and retired counts, or why the store refused its file. */
export type MemoryRepoRow = { readonly repo: string; readonly live: number; readonly retired: number } | { readonly repo: string; readonly error: string };

/** The Memory page: the repos with facts, and one repo's facts, filtered as `klyro recall` filters them. */
export interface MemoryView {
  /** Every repo with a memory file, by name. */
  readonly repos: readonly MemoryRepoRow[];
  /** The repo listed; absent when there are none. */
  readonly repo?: string;
  readonly facts: readonly MemoryFactRow[];
  /** Why the repos, or that repo's file, could not be read. */
  readonly error?: string;
}

/** The Improve page counts the findings that expired within this many days. */
export const EXPIRED_SHOWN_DAYS = 30;

// ---- Activity ----

/** Where a change was made: `ACTIVITY_CLIENTS` of src/activity-log.ts, written out since the browser cannot import that file. */
export type ActivityClient = "local-browser" | "remote-browser" | "mobile" | "mcp" | "cli";

/** How many lines one answer of `GET /admin/activity` holds. */
export const ACTIVITY_SHOWN = 200;

/** One line of the activity log. Its text passes through `safeText`. */
export interface ActivityRow {
  readonly at: string;
  readonly client: ActivityClient;
  /** The device's id; absent when the line has none. */
  readonly device?: string;
  readonly signed: boolean;
  /** A route's id, or a command's names for `cli`; any name for a line of another version. */
  readonly action: string;
  readonly subject?: string;
  /** False when the action failed or may be incomplete. */
  readonly ok: boolean;
}

export interface ActivityDevice {
  readonly id: string;
  /** Its label in the sign-in store now; absent for a device that is no longer there. */
  readonly label?: string;
}

/** The Activity tab: the newest lines that match the filter, and what the whole log holds to filter by. */
export interface ActivityView {
  /** Newest first, at most ACTIVITY_SHOWN. */
  readonly entries: readonly ActivityRow[];
  /** Whether an older line matches too. */
  readonly more: boolean;
  /** Whatever the filter: the clients any line has. */
  readonly clients: readonly ActivityClient[];
  /** Whatever the filter: the devices any line has, in the order of their newest lines. */
  readonly devices: readonly ActivityDevice[];
  /** The sign-in store could not be read, so no device has a label. */
  readonly devicesUnread?: true;
}

// ---- SBOMs ----

/** The formats an SBOM is stored in, in the order the page offers them. */
export const SBOM_FORMATS = ["cyclonedx", "spdx"] as const;
export type SbomFormat = (typeof SBOM_FORMATS)[number];

/** One lockfile of an SBOM. Its texts are other people's: the page shows them through `visibleLine`. */
export type SbomLockfileRow =
  | {
      readonly file: string;
      /** How many packages it has. */
      readonly packages: number;
      /** There when the tool could not look at all of it: its reasons, which may be none. */
      readonly incomplete?: readonly string[];
    }
  | { readonly file: string; readonly problem: string };

/** A repo and the SBOM of its default branch: made, none yet, or with files that could not be read. */
export type SbomRepoRow =
  | {
      readonly repo: string;
      readonly state: "made";
      readonly branch: string;
      readonly commit: string;
      readonly at: string;
      /** In the record's order: a download names one by its place. */
      readonly lockfiles: readonly SbomLockfileRow[];
      /** The lockfiles that are not in it. */
      readonly leftOut: readonly string[];
      /** How many more there are than `leftOut` names. */
      readonly leftOutMore?: number;
    }
  | { readonly repo: string; readonly state: "none" | "unread" };

/** The SBOMs tab: every repo Klyro has an SBOM of, by name. */
export interface SbomsView {
  readonly repos: readonly SbomRepoRow[];
}

// ---- The history of settings ----

/** How many lines one answer of `GET /admin/settings-history` holds. */
export const SETTINGS_HISTORY_READ = 1000;

/** What a change did to one setting: JSON values as Klyro uses them, defaults filled in. A side with no value is left out; null is a value. */
export interface LoggedChange {
  /** The config key, or `track.<switch>` or `track.name` with `track`. */
  readonly setting: string;
  readonly track?: string;
  readonly before?: unknown;
  readonly after?: unknown;
}

/** One line of settings.log, with what it changed where the line holds it. */
export interface SettingsHistoryEntry extends SettingsLogEntry {
  readonly change?: LoggedChange;
}

/** Settings > History. It holds values from before a change, which `GET /settings`, open to a phone, never does. */
export interface SettingsHistoryView {
  /** Newest first, at most SETTINGS_HISTORY_READ. */
  readonly entries: readonly SettingsHistoryEntry[];
  /** Whether the log has an older line. */
  readonly more: boolean;
}

// ---- The config keys and the config file ----

export type ConfigFieldType = "boolean" | "integer" | "number" | "string" | "enum" | "list" | "object";

/** One key of the config schema, as a row of the Settings page edits it. */
export interface ConfigField {
  readonly key: string;
  /** The schema's top-level group, such as "sessions" or "janitor"; "general" for the top-level keys. */
  readonly group: string;
  readonly type: ConfigFieldType;
  readonly nullable: boolean;
  /** The choices of an enum, or of a list of enum values. */
  readonly choices?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  /** The value in use, defaults included, as JSON. */
  readonly value: string;
  /** The default, as JSON; absent when it depends on the machine. */
  readonly default?: string;
  /** Whether the config file sets it; otherwise the default is in use. */
  readonly set: boolean;
  /** A change weakens a safety check, so it needs the passkey once one is registered. */
  readonly signed: boolean;
  /** A `gates.<name>` key, `selfImprovement.autoMerge`, `selfImprovement.requireSignature` or `selfImprovement.qualityGate` whose value in use is looser than its default. */
  readonly looser?: true;
  /** Edited elsewhere (such as the Roles section), shown read-only here. */
  readonly readOnly?: string;
}

export interface ConfigView {
  readonly configFile: string;
  readonly stateDir: string;
  readonly fields: readonly ConfigField[];
  /** The config file as the server parsed it, as formatted JSON; `{}` with no file. */
  readonly file: string;
  /** Changes that need a signature need one now: a passkey is registered. */
  readonly passkey: boolean;
}

/** What `GET /identity` answers: whether the page that asks needs a sign-in, and has one. */
export interface IdentityView {
  readonly signIn: boolean;
  /** Whether this page has a passkey registered; false too when its file cannot be read. */
  readonly passkey: boolean;
  /** Whether the request's token is a live session. */
  readonly signedIn: boolean;
  /** How to get back in without a passkey this page knows. */
  readonly recovery: string;
}

/** How the owner gets back in on the localhost page, for the sign-in page and its API (SPEC "Enrolling and recovery"). */
export const SIGN_IN_RECOVERY =
  "No passkey, or a lost one: run `klyro passkey remove` if needed, then `klyro identity code`, and register here with the code. " +
  "A passkey this page does not know: run `klyro identity code` and sign in with the code. " +
  "Locked out: `klyro identity reset`, or `klyro config set identity.signIn false`.";

/** The same for the Tailscale page, whose passkeys are the devices' own. */
export const REMOTE_SIGN_IN_RECOVERY =
  "Each command runs in a terminal on Klyro's machine. " +
  "No passkey on this device: run `klyro remote enroll` and register here with the code. " +
  "A passkey this page does not know: run `klyro identity code` and sign in with the code. " +
  "Locked out: `klyro identity reset`, or `klyro config set identity.signIn false`.";

/**
 * What `POST /signin` answers with a 403 when the passkey has no device record and no code came with it. The sign-in
 * screen opens its code field for this text and for no other refusal.
 */
export const NEEDS_CODE = "run `klyro identity code` in a terminal and enter the code";

/** Config keys a change of which weakens a security check: signed with the passkey once one is registered (SPEC "Web UI"). */
export const SIGNED_CONFIG_PREFIXES = [
  "gates.",
  "remote.",
  "identity.",
  "sessions.sandbox.",
  "sessions.network.",
  "qualityGate.",
  "sessions.permissionMode",
  "sessions.plugin",
  "sessions.claude",
  "runtimes.",
  "defaultRuntime",
  "sessions.manager.runtime",
  "sessions.worker.runtime",
  "sessions.worker.allowPreviewRuntime",
  "sessions.triage.runtime",
  "sessions.track-author.runtime",
  "sessions.agentRuntimes.",
  "inbox.blindPickRuntime",
  "janitor.disposableIgnored",
  "selfImprovement.repo",
  "selfImprovement.fixes",
  "selfImprovement.autoMerge",
  "selfImprovement.requireSignature",
  "selfImprovement.qualityGate",
  "github.acceptedBypass",
  "github.checksApp",
  "updates.auto",
  "updates.channel",
  "providers.",
  "sensitivePaths",
] as const;

/** Whether `key` is one of `prefixes`, lies under one, or holds one (setting `sessions` whole replaces `sessions.sandbox`). */
function touches(prefixes: readonly string[], key: string): boolean {
  return prefixes.some((p) => {
    const base = p.endsWith(".") ? p.slice(0, -1) : p;
    return key === base || key.startsWith(`${base}.`) || base.startsWith(`${key}.`);
  });
}

/**
 * Whether changing `key` weakens a safety check, so that it needs a passkey to
 * exist first. The localhost page signs every config change once one does;
 * over Tailscale a phone signs it with its own passkey, unless the key stays
 * on the Mac (configStaysOnMac).
 */
export function configChangeSigned(key: string): boolean {
  // Opening the full portal needs no passkey to exist first; once one is registered the localhost page signs it, as every config change.
  if (key === "remote.full") return false;
  return touches(SIGNED_CONFIG_PREFIXES, key);
}

/**
 * Config keys a phone never changes once the Mac has a passkey (SPEC "Remote
 * signing"): what opens remote access, sign-in on both pages, what
 * confines a session, and what chooses a runtime, since a runtime brings its
 * own guard, permission mode and command.
 */
const MAC_ONLY_CONFIG_PREFIXES = [
  "remote.",
  "identity.",
  "sessions.sandbox.",
  "sessions.network.",
  "runtimes.",
  "defaultRuntime",
  "sessions.manager.runtime",
  "sessions.worker.runtime",
  "sessions.worker.allowPreviewRuntime",
  "sessions.triage.runtime",
  "sessions.track-author.runtime",
  "sessions.agentRuntimes.",
  "inbox.blindPickRuntime",
] as const;

/** Whether a change of `key` is made only on the Mac: the key itself, one under it, or a parent that holds one. The server and the pages share this list. */
export function configStaysOnMac(key: string): boolean {
  return touches(MAC_ONLY_CONFIG_PREFIXES, key);
}

/** Track switches whose change to this value weakens a safety check: signed once a passkey is registered. */
export const SIGNED_SWITCHES: Readonly<Record<string, unknown>> = {
  requireSignature: false,
  autoMerge: true,
  scenarioBeforeMerge: false,
  requireBriefReview: false,
  qualityGate: false,
  holdNewDependencies: false,
};

/** Parses a switch value the way the track registry does: JSON first, else the raw text. */
function switchValue(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function switchChangeSigned(name: string, value: string): boolean {
  // `default` removes the track's own value, which can loosen it through the config's gates.
  return Object.hasOwn(SIGNED_SWITCHES, name) && (value === "default" || SIGNED_SWITCHES[name] === switchValue(value));
}

// ---- Passkey and remote access ----

export interface PasskeyStatus extends WithKeyKind {
  readonly registered: boolean;
  readonly registeredAt?: string;
}

export interface RemoteKeyRow extends WithKeyKind {
  readonly id: string;
  readonly label: string;
  readonly origin: string;
  readonly registeredAt: string;
}

export interface RemoteView {
  readonly enabled: boolean;
  readonly login: string | null;
  /** The local page's address. */
  readonly localUrl: string;
  /** The Tailscale address, while remote access is on and its route is recorded. */
  readonly remoteUrl?: string;
  /** Whether Klyro's route is in place, as tailscale serve says now. */
  readonly route?: { readonly ok: boolean; readonly detail: string };
  readonly httpsPort: number;
  readonly keys: readonly RemoteKeyRow[];
  readonly passkey: PasskeyStatus;
  /** Whether `remote.full` is on: every owner action and the web terminal are served over Tailscale. */
  readonly full: boolean;
}

/** One device signed in to either page: the record of one passkey, which browsers that share a synced passkey share. */
export interface DeviceRow extends WithKeyKind {
  readonly id: string;
  /** The page it is for: the localhost page's or the Tailscale page's. */
  readonly kind: "local-browser" | "remote-browser";
  readonly label: string;
  readonly enrolledAt: string;
  /** At most a minute before the last use of any session it had. */
  readonly lastSeenAt: string;
  /** How many live sessions it has. */
  readonly sessions: number;
  /** Whether the request that asked came from it. */
  readonly current: boolean;
}

/** One OAuth client the owner approved, on either page. */
export interface ClientRow {
  readonly id: string;
  /** As the client gave it, escaped: Klyro did not check it. Absent when it gave none. */
  readonly name?: string;
  readonly kind: OAuthClientKind;
  /** The page it was approved on. */
  readonly page: "localhost" | "tailscale";
  /** Escaped, as the name is. */
  readonly redirectUris: readonly string[];
  readonly scopes: readonly OAuthScopeName[];
  readonly approvedAt: string;
  /** Absent when it never used a token. */
  readonly lastSeenAt?: string;
  /** The app's phone for push notifications, never its push token. Absent when it registered none that counts, and when they could not be read. */
  readonly push?: ShownPhone;
}

/** One signing key of the mobile app. Its public key, proof and counter are never in it. */
export interface SigningKeyRow extends WithKeyKind {
  /** The whole id, as `klyro remote keys remove` takes it. */
  readonly id: string;
  /** The id of the client whose key it is; the client may be gone, and then the key signs nothing. */
  readonly client: string;
  /** What the owner calls the phone, escaped. */
  readonly label: string;
  readonly registeredAt: string;
}

/** A signing key's fingerprint, for the owner to compare: the first 32 characters of its id in groups of 4, with a space between them. */
export function keyFingerprint(id: string): string {
  return (id.slice(0, 32).match(/.{1,4}/g) ?? []).join(" ");
}

/** What `GET` and `POST /admin/devices` answer. */
export interface DevicesView {
  readonly devices: readonly DeviceRow[];
  /** The approved clients. Absent when they could not be read, which is never the same as none. */
  readonly clients?: readonly ClientRow[];
  /** The mobile app's signing keys. Absent when they could not be read, which is never the same as none. */
  readonly keys?: readonly SigningKeyRow[];
}

/** What `POST /admin/devices` does. */
export type DeviceAction =
  | { readonly id: "device-revoke"; readonly device: string }
  | { readonly id: "client-revoke"; readonly client: string }
  /** The owner knows this new device or client, `device:<id>` or `client:<id>`: the Inbox stops showing it. */
  | { readonly id: "settle-notice"; readonly notice: string }
  /** Registers the signing key of the approved app `client`, on the localhost page only. The three texts are as the owner pasted and typed them: what is signed is what is stored. */
  | { readonly id: "device-key-add"; readonly client: string; readonly publicKey: string; readonly proof: string; readonly label: string }
  | { readonly id: "sign-out-everywhere" };

/** The most tracks a save signed on the page may stop: one that stops more is made in a terminal. */
export const MAX_LINEAR_STOPS = 500;

/** The state a tested Linear connection was made from, and what saving it stops: the owner signs it, and a save is refused once it is another. */
export interface LinearSeen {
  readonly tracker: TrackerId;
  readonly linear: TeamMapping | null;
  /** The registered Linear tracks a save stops; null when the tracks cannot be read. */
  readonly stops: readonly string[] | null;
}

/** What `POST /admin/linear-connection` saves, on the localhost page only. */
export type LinearConnectionAction =
  | { readonly id: "linear-connect"; readonly mapping: TeamMapping; readonly seen: LinearSeen }
  | { readonly id: "linear-disconnect"; readonly seen: LinearSeen };

/** What `GET /admin/linear-teams` answers. */
export interface LinearTeamsView {
  readonly workspace: string;
  /** Sorted by prefix. */
  readonly teams: ReadonlyArray<{ readonly id: string; readonly prefix: string; readonly name: string }>;
  /** The repos of the registered tracks and of the saved mapping, sorted. */
  readonly repos: readonly string[];
}

/** What `POST /admin/linear-plan` answers for a disconnect. */
export interface LinearDisconnectView {
  /** Whether a save would change a setting. */
  readonly changes: boolean;
  readonly seen: LinearSeen;
}

/** What it answers for a team and a repo that passed the test. */
export interface LinearConnectView extends LinearDisconnectView {
  readonly mapping: TeamMapping;
  readonly teamName: string;
  /** Whether it takes the place of another mapping. */
  readonly replaces: boolean;
  /** Set when the repo was not checked. */
  readonly note?: string;
}

/**
 * An admin action a passkey signs: all of them on the localhost page, and over Tailscale only `remote-off`,
 * `remote-key-remove`, `uninstall` and those of `POST /admin/devices` but `device-key-add`.
 */
export type AdminAction =
  | { readonly id: "passkey-replace" }
  | { readonly id: "remote-setup"; readonly httpsPort?: number | undefined }
  | { readonly id: "remote-off" }
  | { readonly id: "remote-enroll" }
  | { readonly id: "remote-key-remove"; readonly key: string }
  /** Stores the Linear API key whose SHA-256, in lowercase hex, is `digest`: the value itself is never signed. On the localhost page only, as the next. */
  | { readonly id: "linear-key-set"; readonly digest: string }
  | { readonly id: "linear-key-remove" }
  | LinearConnectionAction
  /** Starts the runtime's own sign-in, or with `sessions` that of Klyro's own sessions on it. On the localhost page only. */
  | { readonly id: "runtime-sign-in"; readonly runtime: string; readonly sessions: boolean }
  /** Starts the code host's own sign-in. On the localhost page only. */
  | { readonly id: "code-host-sign-in"; readonly provider: "github" }
  | DeviceAction
  | { readonly id: "uninstall" };

/** What an action on the signed-in devices or the approved clients is in a refusal and in settings.log. It names a device or a client by its short id, never by its label or name. */
export function deviceActionText(action: DeviceAction): string {
  switch (action.id) {
    case "sign-out-everywhere":
      return "signing out everywhere";
    case "device-revoke":
      return `revoking device ${action.device.slice(0, 8)}`;
    case "client-revoke":
      return `revoking client ${action.client.slice(0, 8)}`;
    case "device-key-add":
      return `registering a signing key for client ${action.client.slice(0, 8)}`;
    case "settle-notice": {
      const [kind = "", id = ""] = action.notice.split(":");
      return `confirming ${kind} ${id.slice(0, 8)}`;
    }
  }
}

/**
 * The klyro command an admin action runs, as the owner would type it. No
 * command replaces the passkey: the terminal only removes it (`klyro passkey
 * remove`). None revokes a device either: a terminal has `klyro identity reset`.
 * None confirms a new device or client: the Inbox is where the owner sees it.
 * None registers a signing key: the passkey that signs it is in the browser.
 * A client's revoke has one, `klyro identity clients revoke`, which its line in
 * settings.log names. The code host's sign-in is a command of its own CLI, and
 * which one depends on the state: `GET /admin/code-host` names it.
 */
export function adminCommand(action: Exclude<AdminAction, { readonly id: "passkey-replace" | "code-host-sign-in" } | DeviceAction>): string {
  switch (action.id) {
    case "remote-setup":
      return action.httpsPort !== undefined ? `klyro remote setup --https-port ${action.httpsPort}` : "klyro remote setup";
    case "remote-off":
      return "klyro remote off";
    case "remote-enroll":
      return "klyro remote enroll";
    case "remote-key-remove":
      return `klyro remote keys remove ${action.key}`;
    case "linear-key-set":
      return "klyro linear key set";
    case "linear-key-remove":
      return "klyro linear key remove";
    case "linear-connect":
      return `klyro linear connect ${action.mapping.prefix} ${action.mapping.repo}`;
    case "linear-disconnect":
      return "klyro linear disconnect";
    case "runtime-sign-in":
      return `klyro runtime sign-in ${quote(action.runtime)}${action.sessions ? " --sessions" : ""}`;
    case "uninstall":
      return "klyro uninstall";
  }
}

/** One word of a command, quoted only when the shell needs it. */
const quote = (word: string) => (/^[A-Za-z0-9_./:#@%+=,-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

/** The command for a change of a config key. */
export function configCommand(key: string, value: string): string {
  return ["klyro", "config", "set", key, value].map(quote).join(" ");
}
