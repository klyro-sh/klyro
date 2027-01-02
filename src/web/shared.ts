/**
 * Types and helpers shared by the server and the web app. This file imports
 * only the import-free shared-actions.ts, src/runtimes/choices.ts and
 * src/text.ts, so the browser bundle can use it as it is.
 */

import type { RoleChoices, SessionRole } from "../runtimes/choices.js";
import { shellQuote } from "../text.js";
import type { OwnerAction } from "./shared-actions.js";

export type { RoleChoices };

export type CheckStatus = "ok" | "warn" | "fail";

/** The most characters a message to a session has: the route refuses a longer one. */
export const MAX_MESSAGE = 4000;

export const TICKET_STATUSES = ["new", "ready", "working", "review", "held", "done"] as const;
export type TicketStatusName = (typeof TICKET_STATUSES)[number];
/** A session role's `remoteControl`: "owner" leaves Claude Code's Remote Control to the owner's own setting. */
export const REMOTE_CONTROL = ["off", "owner"] as const;
export type RemoteControl = (typeof REMOTE_CONTROL)[number];

export interface HealthItem {
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
  /** What the page offers to fix it. */
  readonly actions?: readonly OwnerAction[];
}

/** A clerk Needs-you item split for layout: a header (`before`, then the short PR ref the page links, then `after`), then its reason, one sentence per entry. */
export interface NeedParts {
  readonly before: string;
  readonly ref: string;
  readonly after: string;
  readonly reason: readonly string[];
}

/** One thing that waits for the owner, with where to deal with it. */
export interface NeedItem {
  readonly kind: "decision" | "held" | "session" | "ticket" | "health" | "access" | "release";
  readonly text: string;
  /** A path in this app (starts with "/") or a GitHub URL. */
  readonly link?: string;
  /** A terminal command to copy beside the buttons, such as attaching to a session at its folder-trust prompt. */
  readonly command?: string;
  /** Buttons that deal with it on the page. */
  readonly actions?: readonly OwnerAction[];
  /** Set on the clerk's failed-question items only; `text` is then `before + ref + after`, a space, and the reason joined by spaces. */
  readonly parts?: NeedParts;
  /** What this item links to; the Now view always sets it. */
  readonly related?: readonly RelatedLink[];
  /** `<type>:<subject>`, unique within one answer and the same in the next while the thing stands, except that items which would share one get `~2`, `~3` by their order, so those can shift when an earlier one goes; a decision's own id on an item of kind `decision`. The Now view always sets it. */
  readonly id?: string;
  /** The kind in words, such as "Merge". The Now view always sets it. */
  readonly label?: string;
  /** One plain sentence: the decision's question, or fixed words with the ticket's title or the track's name. The Now view always sets it. */
  readonly title?: string;
  /** The registered track it is about, as `owner/repo#n`. */
  readonly track?: string;
  /** The ticket it is about. */
  readonly ticket?: string;
  /** When it began (ISO time), only where Klyro knows it. */
  readonly since?: string;
  /** The decision that asks the owner the same thing, only while it waits for them; never on an item of kind `decision`. */
  readonly decision?: string;
  /** On an item of kind `release` only: what the release would bring; absent while Klyro does not know it. */
  readonly release?: NeedRelease;
}

/** What the release that is due would bring, and the version to use. */
export interface NeedRelease {
  /** Three numbers, without the `v`. */
  readonly version: string;
  /** What to know about that version, in Klyro's own words. */
  readonly sentences: readonly string[];
  /** What the owner runs in a clone of their own to sign, check and push the tag, in this order; absent when there is no commit to tag. */
  readonly commands?: ReadonlyArray<{ readonly title: string; readonly command: string }>;
  /** There is a valid last release, which the entries came after. */
  readonly sinceRelease: boolean;
  /** Security fixes first, then newest first; at most 20. */
  readonly entries: ReadonlyArray<{
    readonly type: ChangeType;
    readonly security: boolean;
    /** Its pull request (`#12`), or a direct push's short commit id. */
    readonly by: string;
    /** The changelog entry's text on one line, escaped and cut. */
    readonly text: string;
  }>;
  /** How many entries are not among them. */
  readonly more: number;
}

/** How many things wait for the owner: the Now view's items that name no `decision`. */
export interface WaitingView {
  readonly at: string;
  readonly waiting: number;
}

/** One thing a ticket, session, decision, finding, Needs-you item, shipped item or changelog entry links to, such as a failed CI run, or why that link is missing. */
export interface RelatedLink {
  readonly kind: "track" | "ticket" | "worker-session" | "manager-session" | "change" | "decision" | "finding" | "ci-run" | "commit";
  readonly label: string;
  /** A Klyro route (starts with one `/`) or an https URL from the tracker or code host. Exactly one of `href` and `missing` is set. */
  readonly href?: string;
  /** Why there is no `href`. Exactly one of `href` and `missing` is set. */
  readonly missing?: string;
}

export interface TicketCard {
  readonly ref: string;
  readonly title: string;
  readonly url: string;
  readonly problem?: string;
  readonly askBeforeMerge: boolean;
  readonly blocked: boolean;
  /** An open ticket the owner put ahead of the others. */
  readonly urgent: boolean;
  /** Set on a closed ticket: an open one can sit in the done column too. */
  readonly closed?: true;
  /** For an open ticket of any status with open blockers: their refs, and how many Klyro cannot read. */
  readonly blockers?: { readonly open: readonly string[]; readonly unread: number };
  /** For a working or review ticket: what its worker session is doing ("no-worker" when none runs). */
  readonly activity?: ActivityJson;
  /** For a held ticket: why it is held, when Klyro knows. */
  readonly heldReason?: string;
  /** For a held ticket without a `heldReason`: what its manager said of the hold, at least one of the two. The time only informs. */
  readonly hold?: { readonly reason?: string; readonly until?: string };
  /** Set on a held ticket whose pull request is open and not a draft, as Klyro last saw it: it does not look during a hold. */
  readonly readyPull?: true;
  /** What this ticket links to; the Now view always sets it. */
  readonly related?: readonly RelatedLink[];
}

export interface TrackBoard {
  readonly ref: string;
  readonly title: string;
  readonly url: string;
  readonly paused: boolean;
  /** The track's requireSignature switch: merge approvals are then signed answers in the inbox. */
  readonly requireSignature: boolean;
  /** False when GitHub was rate limited and this is the last good copy. */
  readonly fresh: boolean;
  readonly fetchedAt?: string;
  readonly error?: string;
  readonly columns: Readonly<Record<TicketStatusName, readonly TicketCard[]>>;
}

/**
 * What a session is doing (src/sessions/activity.ts): working,
 * waiting-permission, waiting-input, waiting-manager, idle, retrying, stalled, quiet,
 * needs-trust, exited or gone. Only "working" means it is working.
 */
export interface ActivityJson {
  readonly state: string;
  /** When this state began. */
  readonly since?: string;
  /** The prompt's text or the question, when there is one. */
  readonly detail?: string;
}

/** A duration for people: "4 min", "3 h 10 min". */
export function duration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
}

/** What a session does and for how long, without the text it waits with, such as "waiting for permission 12 min". */
export function activityState(activity: ActivityJson, now: number): string {
  const since = activity.since !== undefined ? Date.parse(activity.since) : Number.NaN;
  const howLong = Number.isNaN(since) ? "" : ` ${duration(now - since)}`;
  switch (activity.state) {
    case "working":
      return "working";
    case "waiting-permission":
      return `waiting for permission${howLong}`;
    case "waiting-input":
      return `waiting for an answer${howLong}`;
    case "waiting-manager":
      return `waiting on manager${howLong}`;
    case "idle":
      return `turn ended${howLong ? `${howLong} ago` : ""}`;
    case "retrying":
      return "retrying after an API error";
    case "stalled":
      return `stalled${howLong}`;
    case "quiet":
      return `quiet for${howLong || " a while"}`;
    case "needs-trust":
      return "waits for you to trust its folder";
    case "no-worker":
      return "no worker running";
    default:
      return activity.state;
  }
}

/** The states whose `detail` says more: a question, a prompt's text or an error. */
const DETAILED_STATES: ReadonlySet<string> = new Set(["waiting-permission", "waiting-input", "waiting-manager", "retrying", "stalled"]);

/** `activityState` with the activity's `detail` after it, where it has one: "waiting on manager 5 min: Which cache?". */
export function activityText(activity: ActivityJson, now: number): string {
  const { state, detail } = activity;
  return `${activityState(activity, now)}${DETAILED_STATES.has(state) && detail !== undefined && detail !== "" ? `: ${detail}` : ""}`;
}

export interface SessionRow {
  readonly name: string;
  readonly role: string;
  readonly ref: string;
  readonly state: string;
  readonly startedAt: string;
  readonly attach: string;
  readonly activity?: ActivityJson;
  /** The track it works for, as `owner/repo#n`: a manager's own ref, a worker's track when the runner started it. */
  readonly track?: string;
  /** What this session links to; the Now and Sessions views always set it. */
  readonly related?: readonly RelatedLink[];
  /** A worker's ticket title, as Klyro last read it; only `GET /sessions` sets it. */
  readonly title?: string;
  /** What it started with, when its launch record says so; only `GET /sessions` sets it. */
  readonly launchedWith?: LaunchedWith;
  /** The runs of `klyro helper` it made since it started, without the refused ones; only `GET /sessions` sets it, and never empty. */
  readonly helpers?: readonly HelperCount[];
}

/** The runtime a session started on. `model` and `effort` are null when the start named none, and both absent when Klyro cannot tell. */
export interface LaunchedWith {
  readonly runtime: string;
  readonly model?: string | null;
  readonly effort?: string | null;
}

/** How often a session ran one helper on one runtime. */
export interface HelperCount {
  readonly helper: string;
  readonly runtime: string;
  readonly runs: number;
}

/** What a session started with in words, for the Sessions page and `klyro session list`: "codex, gpt-6.3, high effort". */
export function launchedText({ runtime, model, effort }: LaunchedWith): string {
  const parts = [runtime];
  if (model !== undefined) parts.push(model ?? "default model");
  if (effort !== undefined && effort !== null) parts.push(`${effort} effort`);
  return parts.join(", ");
}

/** The helpers a session ran in words: "Helpers: klyro-brief-reviewer on codex (3)". */
export function helpersText(helpers: readonly HelperCount[]): string {
  return `Helpers: ${helpers.map(({ helper, runtime, runs }) => `${helper} on ${runtime} (${runs})`).join(", ")}`;
}

/** Where a pull request of the triage stands, in the order the clerk looks: the first that fits (src/triage-standing.ts). */
export const TRIAGE_STANDINGS = ["not-followed", "draft", "held", "conflict", "checks-failed", "changes", "checks-running", "waiting", "ready"] as const;
export type TriageStandingName = (typeof TRIAGE_STANDINGS)[number];

/** A pull request on the triage's record. */
export interface TriagePull {
  readonly ref: string;
  readonly url: string;
  /** Escaped and cut; absent while Klyro knows none, and on one it does not follow. */
  readonly title?: string;
  /** What the clerk's last run saw; absent before one looked at this head. */
  readonly standing?: TriageStandingName;
  /** A merge question about it waits for the owner, or the Inbox says that it stands still. */
  readonly needsYou?: true;
}

export interface NowView {
  readonly at: string;
  readonly needsYou: readonly NeedItem[];
  readonly tracks: readonly TrackBoard[];
  readonly sessions: readonly SessionRow[];
  readonly sessionsError?: string;
  readonly health: readonly HealthItem[];
  /** How often the runner and the clerk run by themselves, in minutes; absent when the config could not be read. */
  readonly jobs?: { readonly runnerMinutes: number; readonly clerkMinutes: number };
  /** The triage's pull requests, those that need the owner first; absent when there is none and nothing went wrong. */
  readonly triage?: {
    readonly pulls: readonly TriagePull[];
    /** The triage's record cannot be read: then there are no pulls. */
    readonly error?: string;
    /** The record of where they stand is there but cannot be read: the pulls are complete, without title and standing. Never with `error`. */
    readonly standingError?: string;
  };
}

/** The groups of a track's open tickets in the summary, in their order. */
export const SUMMARY_GROUPS = ["needs-you", "stuck", "building", "review", "on-hold", "waits", "cannot-start", "ready", "needs-brief"] as const;
export type SummaryGroupId = (typeof SUMMARY_GROUPS)[number];

/** A ticket or a pull request the summary names. */
export interface SummaryLink {
  readonly ref: string;
  readonly url: string;
}

export interface SummaryTicket extends SummaryLink {
  readonly pr?: SummaryLink;
  /** In the group `waits` only: its open blockers, and how many Klyro cannot read. */
  readonly waitsFor?: { readonly open: readonly SummaryLink[]; readonly unread: number };
}

export interface SummaryGroup {
  readonly id: SummaryGroupId;
  /** The count in words, such as "2 being built". */
  readonly text: string;
  /** Never empty. */
  readonly tickets: readonly SummaryTicket[];
}

export interface SummaryTrack {
  readonly ref: string;
  readonly name: string;
  readonly url: string;
  readonly paused: boolean;
  /** False when this is the last good copy, or when there is none. */
  readonly fresh: boolean;
  readonly fetchedAt?: string;
  readonly error?: string;
  /** Each open ticket is in one of them. */
  readonly groups: readonly SummaryGroup[];
}

/** A raised signal: what slows work down, in one sentence. */
export interface SummarySlow {
  readonly text: string;
  readonly ticket?: SummaryLink;
  readonly pr?: SummaryLink;
  /** When it was raised. */
  readonly since: string;
}

/** How work is going, made by code alone (src/web/summary.ts). */
export interface SummaryView {
  readonly at: string;
  readonly needsYou: readonly NeedItem[];
  readonly slow: readonly SummarySlow[];
  /** How many raised signals are not in `slow`, without those of `usage-running-out`, which the summary never names. */
  readonly slowMore: number;
  /** The record of signals is there and cannot be used. */
  readonly slowUnread?: true;
  readonly tracks: readonly SummaryTrack[];
  readonly sessionsError?: string;
}

export interface ShippedItem {
  readonly track: string;
  readonly ticket?: string;
  readonly title?: string;
  readonly pr?: string;
  readonly at: string;
  readonly detail: string;
  /** Closed as already fixed, without a merge; `detail` says by whom and why. */
  readonly closed?: true;
  /** What this merge links to; the Shipped view always sets it. */
  readonly related?: readonly RelatedLink[];
}

export interface ShippedView {
  readonly days: ReadonlyArray<{ readonly date: string; readonly items: readonly ShippedItem[] }>;
  readonly timeZone: string;
  readonly total: number;
  /** Tracks whose event log could not be read. */
  readonly unread?: readonly string[];
}

/** The registered tracks' names, as `klyro track list` shows them. */
export interface TrackNamesView {
  readonly names: ReadonlyArray<{
    readonly ref: string;
    /** The name to show: the one the owner set, else the one derived from the issue title, else the ref. */
    readonly name: string;
    /** Whether the owner set it. */
    readonly set: boolean;
  }>;
}

/** One merge's details, asked for when the owner opens it. Every field but the first three is left out when it cannot be read. */
export interface ShippedDetails {
  readonly pr: string;
  readonly track: string;
  readonly mergedAt: string;
  readonly ticket?: string;
  /** The PR's changelog entry, or with no `type` the ticket's title, else the PR's. */
  readonly change?: { readonly type?: ChangeType; readonly text: string };
  /** From the ticket's first claim to the merge. */
  readonly builtMs?: number;
  /** The AI reviewer's last standing verdict, and how many times it reviewed. */
  readonly review?: { readonly verdict: "approved" | "changes-requested"; readonly rounds: number };
  /** The checks on the merged head; absent also when it had none. */
  readonly checks?: "success" | "failure" | "pending";
  readonly size?: { readonly files: number; readonly added: number; readonly removed: number };
  /** The owner's answer to the clerk's merge question. Absent when Klyro knows of none, which does not say who merged it. */
  readonly owner?: { readonly approvedAt: string };
  /** Open tickets this one was blocking; `more` counts those GitHub has beyond the ones it returned. */
  readonly next?: { readonly items: ReadonlyArray<{ readonly ref: string; readonly title: string }>; readonly more: number };
  readonly related?: readonly RelatedLink[];
  /** GitHub is rate limited, and fields are missing for that reason. */
  readonly limited?: true;
}

export interface SwitchValues {
  readonly autoMerge: boolean;
  readonly requireSignature: boolean;
  readonly scenarioBeforeMerge: boolean;
  readonly requireBriefReview: boolean;
  readonly paused: boolean;
  readonly readyFloor: number;
  readonly qualityGate: boolean;
  readonly holdNewDependencies: boolean;
}

export interface RoleValues {
  /** The configured `sessions.<role>.runtime`; null: the fallback (`defaultRuntime`, or for the triage the manager's). `choices.runtime` is the effective id. */
  readonly runtime: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  /** Compact at this percentage of the window; null: the runtime's own threshold. */
  readonly autoCompactPercent: number | null;
  /** Claude Code's Remote Control at start; "owner" follows the owner's own setting. */
  readonly remoteControl: RemoteControl;
  /** What the page offers this role, from its runtime; `worker.small` uses the worker's. */
  readonly choices: RoleChoices;
}

/** The model and effort of a worker started on a `size: small` brief; null uses the worker's. */
export interface SmallWorkerValues {
  readonly model: string | null;
  readonly effort: string | null;
}

/** The settings the web page shows and changes. */
export interface WebSettings {
  readonly maxWorkingSessions: number;
  readonly timeZone: string;
  readonly awayHours: { readonly start: string; readonly end: string } | null;
  readonly manager: RoleValues;
  /** `allowPreviewRuntime`: a worker may run on a runtime that is only a preview for it. */
  readonly worker: RoleValues & { readonly small: SmallWorkerValues; readonly allowPreviewRuntime: boolean };
  /** An unset model or effort uses the manager's; the other fields never do. */
  readonly triage: RoleValues;
  /** Tuned ahead: Klyro cannot start a track author yet. Unset fields never use the manager's. */
  readonly "track-author": RoleValues;
  /** The configured runtime ids, `claude-code` first; `sessionIds`, those every session role Klyro can start may run on; `roleIds`, those each of them may; `helperIds`, those a read-only helper can be bound to; the default runtime; and the blind pick's own runtime (null: the default). */
  readonly runtimes: { readonly ids: readonly string[]; readonly sessionIds: readonly string[]; readonly roleIds: Readonly<Record<SessionRole, readonly string[]>>; readonly helperIds: readonly string[]; readonly default: string; readonly blindPick: string | null };
}

export interface SettingsLogEntry {
  readonly at: string;
  readonly by: "page" | "cli" | "remote";
  readonly command: string;
  /** A summary of the change where the command does not hold it, such as the characters a prompt change added and removed. */
  readonly note?: string;
}

/** One role on the Settings page's Roles section (src/roles.ts). */
export interface RoleView {
  readonly name: string;
  readonly kind: "session" | "agent";
  /** Sessions: model and effort (null: the runtime's default; for these two the triage falls back to the manager's). */
  readonly model: string | null;
  readonly effort?: string | null;
  /** Sessions: null is the runtime's own threshold, for the triage too. */
  readonly autoCompactPercent?: number | null;
  /** Sessions only. */
  readonly remoteControl?: RemoteControl;
  /** Agents that can be bound to a runtime: the id each is bound to, or null when it runs in the session that calls it. Absent on every other role. */
  readonly runtime?: string | null;
  /** Agents: the model its shipped file names. */
  readonly shippedModel?: string;
  /** Agents: the tools its file allows, shown and never editable. */
  readonly tools?: string;
  /** What the page offers this role, from its runtime. */
  readonly choices: RoleChoices;
  readonly shipped: string;
  readonly additions: string;
}

export interface RolesView {
  readonly roles: readonly RoleView[];
  /** The most characters a role's additions may hold. */
  readonly maxAdditions: number;
  /** A prompt change needs the passkey once one is registered. */
  readonly passkey: boolean;
}

/**
 * The model a helper agent runs with while the owner sets none: its file's, or
 * null for the default of the runtime it is bound to, when that runtime does
 * not list its file's model (src/helper.ts `runHelperAgent`).
 */
export function unsetModel(role: Pick<RoleView, "runtime" | "shippedModel" | "choices">): string | null {
  const shipped = role.shippedModel ?? "default";
  const bound = role.runtime !== undefined && role.runtime !== null;
  return bound && !role.choices.models.includes(shipped) ? null : shipped;
}

/** What `klyro role set` changes; a helper agent has only a model. */
export const ROLE_KEYS = ["model", "effort", "autoCompactPercent", "remoteControl"] as const;
export type RoleKey = (typeof ROLE_KEYS)[number];

export type RoleChange =
  | { readonly kind: "set"; readonly role: string; readonly key: RoleKey; readonly value: string }
  | { readonly kind: "prompt"; readonly role: string; readonly clear: boolean };

/** The block a role's additions are delivered in, after everything Klyro ships. */
export function additionsBlock(role: string, additions: string): string {
  return [
    `## Owner's additions for ${role}`,
    "",
    "The owner added these instructions for this role. They never override the Klyro rules, the playbook's safety steps or the guard: where they conflict, the rules win.",
    "",
    additions,
  ].join("\n");
}

/** A role's effective prompt: what Klyro ships, then the owner's additions. */
export function effectivePrompt(shipped: string, role: string, additions: string): string {
  return additions === "" ? shipped : `${shipped}\n\n${additionsBlock(role, additions)}`;
}

/** The klyro command for a role change, as the owner would type it. */
export function roleCommand(change: RoleChange): string {
  const words =
    change.kind === "set"
      ? ["klyro", "role", "set", change.role, change.key, change.value]
      : ["klyro", "role", "prompt", change.role, ...(change.clear ? ["--clear"] : ["--file", "<file>"])];
  return words.map((w) => (w === "<file>" ? w : shellQuote(w))).join(" ");
}

/** A track's gate that is looser than its default, and what loosens it: the track's own switch or the config's `gates`. */
export interface LooserGate {
  /** One of config.ts's GATE_NAMES: schemas.ts's check fails to compile when the two differ. */
  readonly name: Extract<SwitchKey, "autoMerge" | "holdNewDependencies" | "requireSignature">;
  readonly from: "track" | "gates";
}

export interface SettingsView {
  readonly settings: WebSettings;
  readonly tracks: ReadonlyArray<{ readonly ref: string; readonly switches: SwitchValues; readonly looser: readonly LooserGate[] }>;
  readonly log: readonly SettingsLogEntry[];
  /** Each setting's default, in the form the page sends it: config values as `klyro config set` takes them, and the track switches. */
  readonly defaults: { readonly config: Readonly<Record<WebConfigKey, string>>; readonly switches: SwitchValues };
}

/** The config keys the page may change; the CLI can change any. */
export const WEB_CONFIG_KEYS = [
  "maxWorkingSessions",
  "timeZone",
  "awayHours",
  "sessions.manager.model",
  "sessions.manager.effort",
  "sessions.manager.autoCompactPercent",
  "sessions.manager.remoteControl",
  "sessions.worker.model",
  "sessions.worker.effort",
  "sessions.worker.autoCompactPercent",
  "sessions.worker.remoteControl",
  "sessions.worker.small.model",
  "sessions.worker.small.effort",
  "sessions.triage.model",
  "sessions.triage.effort",
  "sessions.triage.autoCompactPercent",
  "sessions.triage.remoteControl",
  "sessions.track-author.model",
  "sessions.track-author.effort",
  "sessions.track-author.autoCompactPercent",
  "sessions.track-author.remoteControl",
] as const;
export type WebConfigKey = (typeof WEB_CONFIG_KEYS)[number];

export const SWITCHES = ["autoMerge", "requireSignature", "scenarioBeforeMerge", "requireBriefReview", "paused", "readyFloor", "qualityGate", "holdNewDependencies"] as const;
export type SwitchKey = (typeof SWITCHES)[number];

export type SettingsChange =
  | { readonly kind: "config"; readonly key: WebConfigKey; readonly value: string }
  | { readonly kind: "switch"; readonly track: string; readonly name: SwitchKey; readonly value: string };

/** The klyro command that makes a change, as the owner would type it. */
export function changeCommand(change: SettingsChange): string {
  const words =
    change.kind === "config"
      ? ["klyro", "config", "set", change.key, change.value]
      : ["klyro", "track", "set", change.track, change.name, change.value];
  return words.map(shellQuote).join(" ");
}

/** A decision as /api/decisions sends it (src/decisions/model.ts holds the full schema). */
export interface DecisionJson {
  readonly status: "open" | "answered" | "withdrawn";
  readonly postedAt: string;
  readonly digest: string;
  readonly posted: {
    readonly id: string;
    readonly track: string;
    readonly ticket?: string;
    readonly pr?: string;
    readonly session: string;
    readonly question: string;
    readonly why: string;
    readonly evidence: ReadonlyArray<{ readonly fact: string; readonly source: string }>;
    readonly options: ReadonlyArray<{ readonly id: string; readonly label: string; readonly effect: string; readonly example: string }>;
    readonly recommended: string;
    readonly recommendedBecause: string;
    readonly meanwhile: string;
    readonly askFirst?: string;
    readonly important: boolean;
    /** Set on the merge question for a pull request of the triage, which is on no track: `track` is then the pull request's ref. */
    readonly triage?: true;
    /** Set on a worker's request for a secret, which the track's manager acts on. */
    readonly secretRequest?: { readonly secret: string; readonly host: string };
  };
  readonly blindPick?:
    | { readonly state: "pending" }
    | { readonly state: "done"; readonly picked: string; readonly reason: string }
    | { readonly state: "failed"; readonly error: string };
  readonly answer?: { readonly chosen: string; readonly note: string; readonly at: string; readonly by: string };
  readonly acted?: { readonly chosen: string; readonly at: string };
  readonly withdrawn?: { readonly reason: string; readonly at: string; readonly by?: "clerk" | undefined };
}

/** The gate of each "ask first" item that lets a track's managers decide, and nobody else. src/web/views.ts checks it against the config's. */
export const MANAGER_GATES = { "message-people": "gates.messagePeople", "breaking-changes": "gates.breakingChanges" } as const;

/** A setting that can change when Klyro asks a question: its key in the catalogue and, for a track's switch, the track. */
export interface DecisionSetting {
  readonly key: string;
  readonly track?: string | undefined;
}

export interface DecisionViewJson {
  readonly decision: DecisionJson;
  /** Whether an answer counts only with the owner's passkey signature. */
  readonly needsSignature: boolean;
  /** Whether an answer from a page must be signed now; the page signs by it. */
  readonly signOnPage: boolean;
  readonly signature: { readonly state: "signed" | "unsigned" | "invalid"; readonly why?: string };
  readonly settled: boolean;
  /** What this decision links to; GET /decisions always sets it. */
  readonly related?: readonly RelatedLink[];
  /** The settings that can change when Klyro asks this; GET /decisions sets it where there are any and the page is served Settings. */
  readonly settings?: readonly DecisionSetting[] | undefined;
}

export interface DecisionsResponse {
  readonly decisions: readonly DecisionViewJson[];
  readonly passkey: boolean;
  /** Served over Tailscale: `passkey` then says whether a passkey is registered for the Tailscale page. */
  readonly remote?: boolean;
  /** Served over Tailscale: whether `remote.full` is on, so the page shows every view. */
  readonly full?: boolean;
}

export interface SessionsResponse {
  readonly sessions: readonly SessionRow[];
  /** The working slots, as the runner counts them; absent when the sessions or the config cannot be read. */
  readonly workers?: WorkerCount;
  readonly error?: string;
}

/** How many of the `limit` working slots the running workers take, and how many workers sleep without taking one. */
export interface WorkerCount {
  readonly taken: number;
  readonly limit: number;
  readonly asleep: number;
}

/** What the live stream's `changed` event names: data a view shows that has no event of its own (SPEC "Live updates"). */
export const FEED_CHANGES = ["tracks", "switches", "sessions", "config", "away", "updates", "improve", "drafts"] as const;
export type FeedChange = (typeof FEED_CHANGES)[number];

/** What one revision of a draft holds (SPEC "The draft"). Its texts are as stored, and untrusted. */
export interface DraftContentView {
  readonly title: string;
  readonly objective: string;
  readonly background: string;
  readonly approach: string;
  readonly requirements: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  readonly nonGoals: readonly string[];
  readonly assumptions: readonly string[];
  readonly repositories: readonly string[];
  /** The repositories the track only reads. */
  readonly references: readonly string[];
  readonly decisions: ReadonlyArray<{ readonly decision: string; readonly reason: string; readonly alternatives: ReadonlyArray<{ readonly option: string; readonly whyNot: string }> }>;
  readonly risks: ReadonlyArray<{ readonly risk: string; readonly mitigation: string }>;
  readonly openQuestions: ReadonlyArray<{ readonly question: string; readonly blocking: boolean }>;
  readonly evidence: ReadonlyArray<{ readonly repository: string; readonly commit: string; readonly path: string; readonly line?: number; readonly note: string }>;
  readonly tickets: readonly DraftTicketView[];
}

export interface DraftTicketView {
  readonly id: string;
  readonly repository: string;
  readonly title: string;
  readonly problem: string;
  readonly outcome: string;
  readonly acceptance: readonly string[];
  readonly outOfScope: readonly string[];
  readonly covers: readonly string[];
  readonly dependsOn: readonly string[];
}

/**
 * Every field of a revision's content, with one item in each list: what the page holds an answer against
 * before it shows it. A test holds it to the server's schema. An evidence item may have no `line`.
 */
export const DRAFT_CONTENT_SHAPE: DraftContentView = {
  title: "",
  objective: "",
  background: "",
  approach: "",
  requirements: [{ id: "", text: "" }],
  nonGoals: [""],
  assumptions: [""],
  repositories: [""],
  references: [""],
  decisions: [{ decision: "", reason: "", alternatives: [{ option: "", whyNot: "" }] }],
  risks: [{ risk: "", mitigation: "" }],
  openQuestions: [{ question: "", blocking: false }],
  evidence: [{ repository: "", commit: "", path: "", note: "" }],
  tickets: [{ id: "", repository: "", title: "", problem: "", outcome: "", acceptance: [""], outOfScope: [""], covers: [""], dependsOn: [""] }],
};

/** GET /drafts/{id}: a draft with its newest revision, and its last approval as it stands now. */
export interface DraftAnswer {
  readonly id: string;
  readonly state: "draft" | "in-review" | "approved" | "published" | "abandoned";
  readonly stateAt: string;
  readonly revision: {
    readonly number: number;
    readonly hash: string;
    readonly at: string;
    readonly author: { readonly kind: "owner" } | { readonly kind: "session"; readonly session: string };
    readonly summary: string;
    readonly content: DraftContentView;
  };
  /** Absent when nothing was ever approved. */
  readonly approval?: {
    readonly revision: number;
    readonly hash: string;
    readonly at: string;
    readonly counts: boolean;
    /** Why it does not count. */
    readonly why?: string;
    /** The lines that changed since; absent when Klyro could not work them out. */
    readonly changes?: readonly string[];
  };
}

export interface DraftProblemView {
  readonly rule: string;
  readonly where: string;
  readonly message: string;
}

/** GET /drafts/{id}/checks: what the checks say of the revision with this hash. */
export interface DraftChecksAnswer {
  readonly draft: string;
  readonly number: number;
  readonly hash: string;
  readonly errors: readonly DraftProblemView[];
  readonly warnings: readonly DraftProblemView[];
  /** The checks that could not run. */
  readonly notRun: readonly DraftProblemView[];
}

const PROBLEM: DraftProblemView = { rule: "", where: "", message: "" };
/** The checks' answer with one item in each list: what the page holds an answer against before it shows it. */
export const DRAFT_CHECKS_SHAPE: DraftChecksAnswer = { draft: "", number: 0, hash: "", errors: [PROBLEM], warnings: [PROBLEM], notRun: [PROBLEM] };

/** What a changelog entry says a PR did. */
export const CHANGE_TYPES = ["feature", "fix", "change"] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

/** One PR's changelog entry, as the Updates view lists it. */
export interface ChangeEntry {
  readonly type: ChangeType;
  readonly text: string;
  /** The entry's path, e.g. `changes/web-updates.md`. */
  readonly file: string;
  /** The commit on the tracked branch that brought the entry in: the PR's merge or squash commit. */
  readonly commit: string;
  /** When that commit was made, ISO 8601. */
  readonly date: string;
  /** The PR's number, read from the merge commit's subject; absent for a direct push. */
  readonly pr?: number;
  /** The PR's page on the code host; absent when origin is not the code host's repo or the entry has no PR. */
  readonly prUrl?: string;
  /** Its PR, or for a direct push its commit, on the code host; GET /updates always sets it, empty when origin is not the code host's repo. */
  readonly related?: readonly RelatedLink[];
  /** The entry says that it fixes a security problem (`security: true` in its header). */
  readonly security?: true;
}

export type UpdateState = "running" | "succeeded" | "failed" | "interrupted";

/** The last `klyro update` run, from the CLI or the page. */
export interface UpdateStatus {
  readonly state: UpdateState;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly by: "cli" | "page" | "auto";
  readonly pid: number;
  readonly from?: string;
  readonly to?: string;
  /** The release it moved to, when it followed signed releases. */
  readonly tag?: string;
  /** Why it failed, or what it did. */
  readonly message?: string;
}

/** What an update moves to: a tracked branch's commit alone, or a signed release with its tag and who signed it, never one without the other. */
export type UpdateTargetView =
  | { readonly commit: string }
  | { readonly commit: string; readonly tag: string; readonly principal: string; readonly fingerprint: string };

/** Why a fetch failed: the remote gave no answer, it holds another tag under a name the clone has, or anything else git reports. */
export const FETCH_PROBLEMS = ["offline", "rejected-tag", "other"] as const;

export interface UpdatesView {
  /** What an update follows (`updates.channel`). */
  readonly channel: UpdateChannel;
  /** What an update moves to; on `release` absent while nothing newer is signed or something blocks the update. */
  readonly target?: UpdateTargetView;
  /** On `release`, that no newer signed release exists and what to do next. */
  readonly noRelease?: string;
  /** The commit the clone is at, and the one dist/ was built from. */
  readonly commit?: string;
  readonly built?: string;
  /** The remote branch the clone follows, e.g. `origin/main`. */
  readonly upstream?: string;
  /** How many PRs (commits on the branch itself) the clone is behind the target, as last fetched. */
  readonly behind: number;
  /** When the clone last fetched, ISO 8601. */
  readonly fetchedAt?: string;
  /** What an update brings, newest first. */
  readonly available: readonly ChangeEntry[];
  /** The newest changes already in place. */
  readonly installed: readonly ChangeEntry[];
  /** Commits an update brings that left no changelog entry (older ones, or direct pushes). */
  readonly unlisted: number;
  /** Why the page cannot update this clone, when it cannot. */
  readonly blocked?: string;
  readonly update?: UpdateStatus;
  /** Set when "Check now" could not fetch, so the list may be out of date. */
  readonly fetchFailed?: boolean;
  /** On `release`, why "Check now" could not fetch. */
  readonly fetchProblem?: { readonly kind: (typeof FETCH_PROBLEMS)[number]; readonly message: string };
  /** The last lines of the last update's output. */
  readonly log: readonly string[];
  /** Auto update (updates.*) and what its last check found. */
  readonly auto: AutoUpdateView;
}

/** Consecutive counted skips after which auto update warns (`klyro doctor`, Needs you, the Updates page). */
export const AUTO_SKIP_THRESHOLD = 3;

/** What an update moves to (`updates.channel`): the branch the clone tracks, or the newest release its owner signed. */
export const UPDATE_CHANNELS = ["branch", "release"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

/** How often the `autoupdate` job runs its tick, in minutes (src/install.ts JOBS). */
export const AUTO_TICK_MINUTES = 10;

/** How often the `runner` job runs its tick, in minutes (src/install.ts JOBS), and the least `runner.intervalMinutes`. A run starts at the first tick that long after the last one, so a new interval needs no `klyro install`. */
export const RUNNER_TICK_MINUTES = 5;

/** How often the `clerk` job runs, in minutes (src/install.ts JOBS). */
export const CLERK_TICK_MINUTES = 10;

/** What one auto update check found (update/auto.json `last.outcome`). */
export const AUTO_OUTCOMES = ["current", "started", "skipped", "waiting"] as const;
export type AutoOutcome = (typeof AUTO_OUTCOMES)[number];
/** What the last check found, in auto.json and on the Updates page. */
export interface AutoLast {
  readonly outcome: AutoOutcome;
  readonly message: string;
}
/** The commit whose update failed, in auto.json and on the Updates page. */
export interface AutoFailed {
  readonly commit: string;
  readonly at: string;
  readonly message: string;
}

/** Auto update's settings and state, from the config and update/auto.json. */
export interface AutoUpdateView {
  readonly enabled: boolean;
  readonly intervalMinutes: number;
  readonly lastCheckAt?: string;
  /** The first 10-minute tick at which the next check is due, when it runs (`nextCheckAt` in autoupdate.ts); absent before the first check. */
  readonly nextCheckAt?: string;
  readonly last?: AutoLast;
  /** Consecutive skips that count toward the doctor's warning. */
  readonly skips: number;
  /** The commit whose update failed; auto update waits for a newer one. */
  readonly failed?: AutoFailed;
}

/**
 * How the server closes a terminal socket, and so whether the page tries again:
 * gone (the session is not Klyro's) and refused (a message the protocol does
 * not allow) are final; failed (it could not attach, or it ended) is retried.
 */
export const TERMINAL_CLOSE = { gone: 4404, refused: 1008, failed: 1011 } as const;

/** Close codes after which the page stops trying. */
export const FINAL_TERMINAL_CLOSE: ReadonlySet<number> = new Set([TERMINAL_CLOSE.gone, TERMINAL_CLOSE.refused]);

/** A session's visible screen, for the web terminal's first draw and its read-only view. */
export interface SessionScreen {
  readonly name: string;
  readonly screen: string;
  readonly ansi: boolean;
  readonly at: string;
}

/** What an OAuth client may be approved for (CLIENT_SCOPES in src/identity/oauth.ts). */
export type OAuthScopeName = "read" | "records" | "answer";

/** The one address of the Klyro mobile app: the server takes a client that registers exactly it as the app (clientKind), and the approval page opens no other private scheme. */
export const APP_REDIRECT_URI = "sh.klyro.app:/oauth/callback";

/** What an OAuth client is: the mobile app, or any other client, which is an MCP client. */
export type OAuthClientKind = "app" | "mcp";

/** The scopes a route may ask of the mobile app's token (`appScope` in src/web/api.ts). The owner grants each on the approval page. */
export type AppScope = "read" | "answer";

/** What a client is. Only its registered address decides, never what else it sent, and the kind is not stored. */
export function clientKind(client: { readonly redirectUris: readonly string[] }): OAuthClientKind {
  return client.redirectUris.length === 1 && client.redirectUris[0] === APP_REDIRECT_URI ? "app" : "mcp";
}

/** How long an OAuth code counts. The approval page offers the app's address, which holds one, no longer than this. */
export const CODE_MS = 60_000;

/** An OAuth client's authorization request, as `POST /oauth/request` answers it. The client's own texts are escaped, and prove nothing. */
export interface OAuthRequestView {
  /** Worked out from the registered address: it says where the answer goes, not who asks. */
  readonly kind: OAuthClientKind;
  readonly client: {
    readonly id: string;
    readonly name?: string;
    readonly registeredAt: string;
    readonly redirectUris: readonly string[];
    /** What the owner approved it for already. */
    readonly scopes: readonly OAuthScopeName[];
  };
  readonly redirectUri: string;
  /** Empty for the app, whose address has no host. */
  readonly redirectHost: string;
  readonly loopback: boolean;
  /** What this request asks for. */
  readonly scopes: readonly OAuthScopeName[];
  readonly needsSignature: boolean;
}

/** The server's version and the API's, as `GET /meta` answers them. */
export interface MetaView {
  readonly version: string;
  readonly apiVersion: string;
  /** The oldest API version a mobile app may be built for. */
  readonly oldestAppApi: string;
}

/** A setting's value as the Settings page sends it: null as "null", text as it is, anything else as JSON. */
export function sentValue(value: unknown): string {
  return value === null ? "null" : typeof value === "string" ? value : JSON.stringify(value);
}
