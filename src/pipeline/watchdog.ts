import type { Clock } from "../clock.js";
import { configSchema, type KlyroConfig } from "../config.js";
import type { Inbox } from "../decisions/inbox.js";
import { isClerkFindingQuestion } from "../decisions/model.js";
import { DecisionNotFoundError } from "../decisions/store.js";
import type { EventBus, NewEvent } from "../events/bus.js";
import { LockTimeoutError } from "../lock.js";
import { type SessionActivity, waitsOnBackgroundShells } from "../sessions/activity.js";
import { API_ERRORS, type ApiErrorWord } from "../sessions/api-errors.js";
import { restartPrompt, RETRY_WAITS_MS } from "../sessions/failures.js";
import type { SessionRecord } from "../sessions/registry.js";
import type { SessionRestore } from "../sessions/restore.js";
import { DEFAULT_SCREEN_READER, sessionScreen } from "../runtimes/index.js";
import type { EndedTurn, RuntimeScreen, ScreenReader } from "../runtimes/types.js";
import { lastNonBlank, plainScreen, screenRows } from "../sessions/screen-redact.js";
import type { ResumeOutcome, SessionService, SessionState, SessionView } from "../sessions/service.js";
import { safeText } from "../text.js";
import { sleepsOnWait } from "./sleeping-waits.js";
import { parseTicketRef } from "../refs.js";
import { errorReason } from "./errors.js";
import { FIX_IS_FIXED } from "./finding-answers.js";
import { findingHeadTag, parseFindingQuestionId } from "./held-findings.js";
import { keptOnHead } from "./kept-findings.js";
import { type ClerkState, managerKey, type StallCause, type StallEntry, type StallFix } from "./state.js";

/**
 * The stall watchdog (SPEC "Stall watchdog"): once per clerk run it decides
 * which worker and manager sessions should be working, and names why each
 * one is not. Code only: no model call and no GitHub call. It raises what only
 * the owner can clear as a "Needs you" item, tells an idle manager once to
 * brief the tickets its short track waits for, and records a health issue for
 * what it cannot name. For a worker idle
 * on a review that asks for changes it sends one fixed message, within caps and
 * a stop rule, and it tells the manager of that cause and of a worker's unsent
 * line with a `stall` event. A worker stalled on a retried API error after its
 * automatic retries is restarted once with its conversation, within the same
 * caps. Each message, restart, report and raise goes to the fix log
 * (`stallFixes`).
 */

/** Why a session that should be working is not; the list lives with the clerk's state schema, which stores it. */
export { STALL_CAUSES, type StallCause } from "./state.js";

export interface Stall {
  readonly cause: StallCause;
  readonly ownerOnly: boolean;
}

/** A ticket as the clerk last read it (`state.tickets`). */
export interface StallTicket {
  readonly status: string;
  readonly closed: boolean;
  readonly ciPending: boolean;
  readonly pull?: { readonly pr: string; readonly head: string; readonly approved: boolean; readonly changesRequested: boolean } | undefined;
}

export interface StallInput {
  readonly role: "worker" | "manager";
  readonly activity: SessionActivity;
  /** The session's screen, which may hold SGR escape codes, or undefined when it could not be read. */
  readonly screen: string | undefined;
  /** A worker's ticket; undefined for a manager or a ticket the clerk never read. */
  readonly ticket?: StallTicket | undefined;
  /** A manager's events after its cursor that are at least `MANAGER_EVENT_GRACE_MS` old. */
  readonly waiting: number;
  /** The session's runtime's screen reader; unset, Claude Code's (`DEFAULT_SCREEN_READER`). */
  readonly reader?: ScreenReader;
}

const GH_LOGIN = /gh auth login|HTTP 401: Bad credentials|No GitHub token: set GITHUB_TOKEN/;
/** Klyro's own refusal of an answer that must be signed (src/web/server.ts). */
const PASSKEY = /needs your passkey/;

/** A worker's causes that its manager clears, not the owner: raised to the Health page, never to Now. */
const MANAGER_CAUSES: ReadonlySet<StallCause> = new Set(["permission-prompt", "menu", "review-finding", "api-error", "unclassified"]);

/**
 * How long an event past a manager's cursor stands before the manager counts
 * as one that should be working. A manager whose watcher works wakes within
 * seconds, and an event this clerk run wrote has had no chance to wake it.
 */
export const MANAGER_EVENT_GRACE_MS = 5 * 60_000;

/**
 * Whether a fix log entry is a compaction. A compaction reuses the existing
 * `unclassified` cause and `message` action, so `clerk.json`'s strict schema
 * does not change; only the watchdog's compaction writes that pair.
 */
export function isCompaction(fix: Pick<StallFix, "cause" | "action">): boolean {
  return fix.cause === "unclassified" && fix.action === "message";
}

function bottom(screen: string | undefined, n: number): string {
  return screen === undefined ? "" : screenRows(plainScreen(screen)).slice(-n).join("\n");
}

/** How the screen says the last turn ended, for a runtime whose reader can tell (`endedTurn`). */
export function endedTurnOn(reader: ScreenReader, screen: string | undefined): EndedTurn | undefined {
  return reader.endedTurn?.(lastNonBlank(screen, 15));
}

/** Whether the session should be working now: a worker on its ticket, or a manager with events to handle. */
function shouldWork(input: Omit<StallInput, "screen">): boolean {
  const { role, activity, ticket } = input;
  if (activity.state === "working" || activity.state === "retrying" || activity.state === "exited" || activity.state === "gone") return false;
  // The runtime resumes a turn that ended while background shells run once they end.
  if (waitsOnBackgroundShells(activity)) return false;
  if (role === "manager") return input.waiting > 0;
  // A worker waiting on its manager: the manager is the one that should act.
  if (activity.state === "waiting-manager") return false;
  if (ticket === undefined || ticket.closed || ticket.ciPending) return false;
  return ticket.status === "working" || (ticket.status === "review" && ticket.pull?.changesRequested === true);
}

/**
 * Why a session that should be working is not, or undefined when it should
 * not be working or is. The first rule that matches wins (SPEC "Stall watchdog").
 */
export function classifyStall(input: StallInput): Stall | undefined {
  if (!shouldWork(input)) return undefined;
  const { role, activity, screen, ticket } = input;
  const reader = input.reader ?? DEFAULT_SCREEN_READER;
  const state = activity.state;
  if (state === "needs-trust") return { cause: "folder-trust", ownerOnly: true };
  // Without a hook for a failed turn, these states are all the session shows of one.
  if (state === "quiet" || state === "waiting-permission" || state === "idle") {
    const ended = endedTurnOn(reader, screen);
    if (ended !== undefined) return { cause: ended === "signed-out" ? "runtime-login" : "usage-limit", ownerOnly: true };
  }
  if (state === "waiting-permission" && (reader.permissionPrompt(bottom(screen, 25)) || /permission/i.test(activity.detail ?? ""))) {
    return { cause: "permission-prompt", ownerOnly: true };
  }
  if (state === "waiting-permission" || state === "waiting-input") return { cause: "menu", ownerOnly: false };
  if (state === "stalled" && activity.failure?.ownerOnly === true) return { cause: "owner-error", ownerOnly: true };
  const tail = lastNonBlank(screen, 15);
  // `usageLimit` reads the session's own words too, so a reader with `endedTurn` is not asked.
  if ((state === "stalled" || state === "idle") && reader.endedTurn === undefined && reader.usageLimit(tail)) return { cause: "usage-limit", ownerOnly: true };
  if (state === "stalled") return { cause: "api-error", ownerOnly: false };
  if (state === "idle") {
    if (GH_LOGIN.test(tail)) return { cause: "gh-login", ownerOnly: true };
    if (PASSKEY.test(tail)) return { cause: "passkey", ownerOnly: true };
    if (screen !== undefined && reader.typedText(screen) !== undefined) return { cause: "unsent-prompt", ownerOnly: role === "manager" };
    if (role === "worker" && ticket?.status === "review" && ticket.pull?.changesRequested === true) return { cause: "review-finding", ownerOnly: false };
  }
  return { cause: "unclassified", ownerOnly: false };
}

/** The text for a cause a message from Klyro cannot clear, on Now or, for one the worker's manager clears, on Health; fixed words and the runtime's name, no screen text. */
export function needsYouText(cause: StallCause, session: string, minutes: number, runtimeName: string): string | undefined {
  switch (cause) {
    case "permission-prompt":
      return `${session} has waited ${minutes} min on a ${runtimeName} permission prompt; its track's manager can answer it with \`klyro session choose\``;
    case "usage-limit":
      return `${session} stopped at the ${runtimeName} usage limit, first seen ${minutes} min ago; once it resets, open its terminal and tell it to carry on`;
    case "runtime-login":
      return `${session} was signed out of ${runtimeName}; run \`klyro doctor\` for the command that signs in again, then open its terminal and tell it to carry on`;
    case "gh-login":
      return `${session} needs a GitHub login; run gh auth login in a terminal, then open its terminal and tell it to carry on`;
    case "passkey":
      return `${session} waits for your passkey; sign the waiting answer in the Inbox on localhost`;
    case "unsent-prompt":
      return `${session} has had a line typed in its prompt and not sent for ${minutes} min; open its terminal and send or clear it`;
    default:
      return undefined;
  }
}

/**
 * One short line for a session the watchdog marked as a health issue, for the
 * doctor's `stalls` check and the Now page: Klyro-made names, refs, a count
 * and fixed words, never screen text.
 */
export function stallLine(entry: StallEntry, now: number): string {
  const role = entry.role ?? (entry.ticket !== undefined ? "worker" : "manager");
  const minutes = Math.floor((now - entry.since) / 60_000);
  const cause = entry.cause === "unclassified" ? "no known cause" : entry.cause;
  return `${safeText(entry.session ?? "")}: ${role} on ${safeText(entry.ticket ?? entry.track)}, stalled ${minutes} min, ${cause}`;
}

/** The Health page's text once restarts did not get a worker past an API error. */
function restartedText(session: string, what: string, n: number): string {
  return `${session} stalled on ${what} after its automatic retries, and Klyro has restarted it ${n} time(s) in the last 7 days; its track's manager decides what it does next, and asks you if it needs you`;
}

/** The Health page's text when Klyro could not restart a worker stalled on an API error. */
function couldNotRestartText(session: string, what: string): string {
  return `${session} stalled on ${what} after its automatic retries, and Klyro could not restart it; its track's manager decides what it does next, and asks you if it needs you`;
}

/** The Health page's text once automatic messages did not clear a review-finding. */
function stopText(session: string, pr: string, n: number): string {
  return `${session} stayed idle on ${pr} with changes requested after ${n} automatic message(s); its track's manager checks whether a re-review is due and tells it what to do next`;
}

/** The message to a worker idle on a review that asks for changes. Fixed words, refs and a SHA only: no GitHub text reaches the worker's prompt. */
export function reviewFindingText(pr: string, sha7: string, minutes: number): string {
  return `Klyro: ${pr} has changes requested on ${sha7}, and you have been idle for ${minutes} minutes. Settle each open review finding: fix it and push, or contest it in its thread, or in a PR comment quoting its id when it has no thread. ${FIX_IS_FIXED} Then carry on with your ticket.`;
}

type StallPull = NonNullable<StallTicket["pull"]>;

/** What a track read this run says about its startable tickets. */
export interface TrackFacts {
  readonly closed: boolean;
  /** The count the clerk passes to `readyFloor`. */
  readonly startable: number;
  readonly floor: number;
  /** Open `new` tickets with no status problem and no open or unread blocker, in sub-issue order. */
  readonly briefable: readonly string[];
}

/** A registered track: its name as `owner/repo#n` and whether it is paused. */
export interface WatchedTrack {
  readonly name: string;
  readonly paused: boolean;
}

export interface WatchdogDeps {
  readonly sessions: Pick<SessionService, "readScreen" | "send" | "restart" | "compact">;
  /** Builds a worker's restart command; without it, no worker is restarted. */
  readonly restorer?: Pick<SessionRestore, "resumeStart">;
  readonly events: Pick<EventBus, "read" | "cursor" | "append">;
  readonly inbox?: Pick<Inbox, "store" | "viewOf">;
  readonly clock: Clock;
  /** Holds each session's recorded wait. */
  readonly stateDir: string;
  readonly dryRun?: boolean;
  readonly watchdog?: KlyroConfig["watchdog"];
  /** The screen reader and display name of the runtime a session runs on; unset, `sessionScreen`. */
  readonly screens?: (record: SessionRecord) => RuntimeScreen;
}

export interface WatchdogReport {
  readonly actions: string[];
  readonly notes: string[];
  /** Events written this run. */
  events: number;
}

const LIVE: ReadonlySet<SessionState> = new Set(["running", "needs-trust", "needs-attention"]);
/** A manager in one of these states already shows on the Now page at once (src/web/views.ts): the watchdog only records it. */
const MANAGER_SHOWN: ReadonlySet<string> = new Set(["waiting-permission", "waiting-input", "quiet", "stalled"]);

/** A short track's `head`: the tickets its manager could brief when the entry was made. */
function readyShortHead(briefable: readonly string[]): string {
  return briefable.map((t) => t.toLowerCase()).sort().join(",");
}

/** Whether `head` holds every one of these tickets: fewer tickets are nothing new to tell the manager. An older Klyro's `head` is a hash and holds none. */
function coversAll(head: string | undefined, briefable: readonly string[]): boolean {
  const known = new Set(head?.split(","));
  return briefable.every((t) => known.has(t.toLowerCase()));
}

/** Up to 5 refs, then a count of the rest. */
function refList(refs: readonly string[]): string {
  const more = refs.length - 5;
  return `${refs.slice(0, 5).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** Runs the watchdog once; the clerk calls it after the trust watch, before it writes its state. */
export async function watchStalls(
  deps: WatchdogDeps,
  state: ClerkState,
  report: WatchdogReport,
  sessions: readonly SessionView[],
  tracks: readonly WatchedTrack[],
  facts: ReadonlyMap<string, TrackFacts>,
  /** Workers the clerk's session watch sent a carry-on line or a nudge this run: no review-finding message for them this run. */
  told: ReadonlySet<string> = new Set(),
  /** Workers this run told of a secret or restarted for one (./secret-answers.ts): nothing is done to them, and no stall is recorded. */
  served: ReadonlySet<string> = new Set(),
): Promise<void> {
  await new Watchdog(deps, state, report, sessions, tracks, facts, told, served).run();
}

class Watchdog {
  private readonly thresholdMs: number;
  /** The tickets open decisions name, read once per run, when the first short track needs them. */
  private asked: Promise<ReadonlySet<string | undefined>> | undefined;
  private readonly settings: KlyroConfig["watchdog"];

  constructor(
    private readonly deps: WatchdogDeps,
    private readonly state: ClerkState,
    private readonly report: WatchdogReport,
    private readonly sessions: readonly SessionView[],
    private readonly tracks: readonly WatchedTrack[],
    private readonly facts: ReadonlyMap<string, TrackFacts>,
    private readonly told: ReadonlySet<string>,
    private readonly served: ReadonlySet<string>,
  ) {
    this.settings = deps.watchdog ?? configSchema.shape.watchdog.parse(undefined);
    this.thresholdMs = this.settings.thresholdMinutes * 60_000;
  }

  private get now(): number {
    return this.deps.clock.now();
  }

  private get dry(): boolean {
    return this.deps.dryRun === true;
  }

  /** The screen reader and display name of the runtime a session runs on. */
  private screenFor(record: SessionRecord): RuntimeScreen {
    return (this.deps.screens ?? sessionScreen)(record);
  }

  private act(line: string): void {
    this.report.actions.push(`${this.dry ? "would " : ""}${line}`);
  }

  private track(name: string | undefined): WatchedTrack | undefined {
    if (name === undefined) return undefined;
    return this.tracks.find((t) => t.name.toLowerCase() === name.toLowerCase());
  }

  async run(): Promise<void> {
    this.clearFixes();
    const kept = new Set<string>();
    for (const session of this.sessions) await this.watchSession(session, kept);
    for (const key of Object.keys(this.state.watchdog)) if (key.startsWith("session:") && !kept.has(key)) delete this.state.watchdog[key];
    for (const track of this.tracks) await this.watchTrack(track);
    // A track no longer registered.
    for (const [key, entry] of Object.entries(this.state.watchdog)) {
      if (key.startsWith("track:") && this.track(entry.track) === undefined) await this.drop(key, entry, `${entry.track} is no longer registered`);
    }
  }

  /**
   * Whether a held-finding question for the PR's current head waits: open, or
   * answered with a signature and not yet acted on. An unsigned answer does
   * not count. A failed read counts as none.
   */
  private async heldFindingWaits(session: string, pull: StallPull): Promise<boolean> {
    const inbox = this.deps.inbox;
    if (inbox === undefined) return false;
    const tag = findingHeadTag(pull.pr, pull.head);
    try {
      for (const decision of await inbox.store.list({ pr: pull.pr })) {
        if (!isClerkFindingQuestion(decision) || parseFindingQuestionId(decision.posted.id)?.headTag !== tag) continue;
        if (decision.status === "open") return true;
        if (decision.status !== "answered" || decision.acted !== undefined) continue;
        const view = await inbox.viewOf(decision);
        if (view.settled && view.signature.state === "signed") return true;
      }
    } catch (error) {
      this.report.notes.push(`${session}: held-finding questions could not be read (${errorReason(error)})`);
    }
    return false;
  }

  /** Classifies one session, keeps its entry and acts once the threshold passed. Adds its key to `kept` while it has one. */
  private async watchSession(session: SessionView, kept: Set<string>): Promise<void> {
    const { record, activity } = session;
    if ((record.role !== "worker" && record.role !== "manager") || !LIVE.has(session.state) || activity === undefined || this.served.has(record.name)) return;
    const role = record.role;
    const key = `session:${record.name.toLowerCase()}`;
    const ticket = role === "worker" ? this.state.tickets[record.ref.toLowerCase()] : undefined;
    const track = this.track(role === "manager" ? record.ref : (ticket?.track ?? record.track));
    if (track === undefined || track.paused || this.facts.get(track.name.toLowerCase())?.closed === true) return;
    let waiting = 0;
    if (role === "manager") {
      try {
        const ref = parseTicketRef(track.name);
        // An event newer than the grace, such as one this clerk run wrote, does not count yet.
        const events = await this.deps.events.read(ref, await this.deps.events.cursor(ref));
        waiting = events.filter((e) => Date.parse(e.at) <= this.now - MANAGER_EVENT_GRACE_MS).length;
      } catch (error) {
        this.report.notes.push(`${record.name}: its events could not be read (${(error as Error).message}); its stall entry is left as it was`);
        if (this.state.watchdog[key] !== undefined) kept.add(key);
        return;
      }
    }
    const input = { role, activity, ticket, waiting };
    if (!shouldWork(input)) return;
    // Asleep until another ticket ends or the owner answers a decision, which the clerk's session watch follows. Findings on its own PR still count.
    if (activity.state === "idle" && ticket?.status === "working" && (await sleepsOnWait(this.deps.stateDir, record.name, { tickets: this.state.tickets, decisions: this.deps.inbox?.store, now: this.now, tracks: this.tracks.map((t) => t.name), read: this.facts }))) return;
    // Read only for a session that should be working and is not.
    const screen = await this.deps.sessions.readScreen(record.name, { styles: true });
    const { reader, runtimeName } = this.screenFor(record);
    const stall = classifyStall({ ...input, screen, reader });
    if (stall === undefined) return;
    // The owner is asked about a held finding on this head: the worker waits on that answer, not on a message.
    if (stall.cause === "review-finding" && ticket?.pull !== undefined && (await this.heldFindingWaits(record.name, ticket.pull))) return;
    kept.add(key);
    const head = stall.cause === "api-error" ? (activity.failure !== undefined ? String(activity.failure.runAt) : undefined) : ticket?.pull?.head;
    let entry = this.state.watchdog[key];
    if (entry === undefined || entry.cause !== stall.cause || entry.head !== head) {
      entry = {
        cause: stall.cause,
        ownerOnly: stall.ownerOnly,
        track: track.name,
        session: record.name,
        role,
        ...(role === "worker" ? { ticket: record.ref } : {}),
        activitySince: activity.since,
        since: this.now,
        ...(head !== undefined ? { head } : {}),
        fixes: 0,
      };
    } else {
      entry = { ...entry, activitySince: activity.since };
    }
    this.state.watchdog[key] = entry;
    // Counted afresh each run, so a new head, a stop and a clearing all show in it.
    if (stall.cause === "review-finding") entry.fixes = this.pendingMessages(record.name).length;
    if (this.now - entry.since < this.thresholdMs) return;
    // The Now page already shows such a manager at once.
    if (role === "manager" && MANAGER_SHOWN.has(activity.state)) return;
    const text = stall.ownerOnly ? needsYouText(stall.cause, record.name, Math.floor((this.now - entry.since) / 60_000), runtimeName) : undefined;
    if (text !== undefined) return this.raise(entry, session, activity, text);
    if (role === "worker" && stall.cause === "review-finding" && ticket?.pull !== undefined) {
      // The clerk typed a carry-on line or a nudge into it this run: no message and no report until the next run.
      if (this.told.has(record.name)) return;
      // The message goes first, so the event can say whether it went out.
      const sent = await this.fixReviewFinding(entry, session, activity, ticket.pull);
      entry.fixes = this.pendingMessages(record.name).length;
      await this.reportStall(entry, record.name, ticket.pull, sent);
      return;
    }
    if (role === "worker" && stall.cause === "api-error" && head !== undefined) {
      await this.fixApiError(entry, session, activity, head);
      return;
    }
    if (role === "worker" && stall.cause === "unsent-prompt") {
      await this.reportStall(entry, record.name, undefined, false);
      return;
    }
    // The same tail `classifyStall` reads, computed only for an idle worker's unclassified stall.
    if (role === "worker" && stall.cause === "unclassified" && activity.state === "idle" && reader.compactAsk(lastNonBlank(screen, 15))) {
      if (await this.compactWorker(entry, record.name, activity)) return;
    }
    if (stall.cause === "unclassified" && entry.health === undefined) {
      entry.health = { at: this.now, state: activity.state };
      this.act(`record ${record.name} as stalled (unclassified)`);
    }
  }

  /**
   * Writes the session's one item, for the owner or (`MANAGER_CAUSES`) for System > Health, replacing the session watch's for it. Written again on every run while the cause stands.
   * A string `action` is the run's action line instead of the default one, which is added only on the run that sets `raisedAt`; null adds none.
   */
  private raise(entry: StallEntry, session: SessionView, activity: SessionActivity, text: string, action?: string | null, toOwner = entry.role !== "worker" || !MANAGER_CAUSES.has(entry.cause)): void {
    const name = session.record.name;
    const base = `stall:${entry.cause}:${name.toLowerCase()}`;
    const key = toOwner ? base : managerKey(base);
    for (const [k, e] of Object.entries(this.state.escalated)) if (k !== key && e.session === name) delete this.state.escalated[k];
    const first = entry.raisedAt === undefined;
    const at = entry.raisedAt ?? this.now;
    entry.raisedAt = at;
    if (typeof action === "string") this.act(action);
    else if (action === undefined && first) this.act(`raise ${name} (${entry.cause}) to ${toOwner ? "the Inbox" : "System > Health"}`);
    this.state.escalated[key] = {
      kind: "stall",
      track: entry.track,
      ...(entry.ticket !== undefined ? { ticket: entry.ticket } : {}),
      session: name,
      state: activity.state,
      since: activity.since,
      at,
      text,
    };
  }

  /**
   * Settles each open fix log entry. A review-finding message or raise:
   * `ended` once its session is gone, `cleared` once its ticket is closed,
   * out of review or no longer has changes requested; a ticket the clerk never
   * read, or one in review whose PR this run could not read, leaves it as it
   * is. An api-error restart or raise: `ended` once its session is gone,
   * `cleared` once the session is past that run of failures; a session with no
   * activity leaves it as it is. A dry run changes nothing.
   */
  private clearFixes(): void {
    if (this.dry) return;
    for (const fix of this.state.stallFixes) {
      if (fix.outcome !== "pending" && fix.outcome !== "raised") continue;
      const session = this.sessions.find((s) => s.record.name.toLowerCase() === fix.session.toLowerCase() && LIVE.has(s.state));
      let outcome: StallFix["outcome"] | undefined;
      if (fix.cause === "review-finding") {
        if (session === undefined) outcome = "ended";
        else {
          const ticket = fix.ticket === undefined ? undefined : this.state.tickets[fix.ticket.toLowerCase()];
          // A ticket in review whose PR this run could not read has no `pull`: nothing is known, so nothing changes.
          const unread = ticket !== undefined && !ticket.closed && ticket.status === "review" && ticket.pull === undefined;
          if (ticket !== undefined && !unread && (ticket.closed || ticket.status !== "review" || ticket.pull?.changesRequested !== true)) outcome = "cleared";
        }
      } else if (isCompaction(fix) && fix.outcome === "pending") {
        // A compaction: settled once its idle spell is over.
        if (session === undefined) outcome = "ended";
        else if (session.activity !== undefined && String(session.activity.since) !== fix.head) outcome = "cleared";
      } else if (fix.cause === "api-error" && ((fix.action === "restart" && fix.outcome === "pending") || (fix.action === "raise" && fix.outcome === "raised"))) {
        if (session === undefined) outcome = "ended";
        else if (session.activity !== undefined) {
          const failure = session.activity.failure;
          if (failure === undefined || String(failure.runAt) !== fix.head) outcome = "cleared";
        }
      }
      if (outcome !== undefined) {
        fix.outcome = outcome;
        fix.outcomeAt = this.now;
      }
    }
  }

  /**
   * An idle worker past the threshold whose screen asks for a compaction: one
   * `/compact` per idle spell (its activity's `since`), with `autoFix` on and
   * within the hourly cap it shares with messages and restarts. Returns
   * whether it was typed (or would be, in a dry run).
   */
  private async compactWorker(entry: StallEntry, name: string, activity: SessionActivity): Promise<boolean> {
    if (!this.settings.autoFix) return false;
    const spell = String(activity.since);
    const own = this.state.stallFixes.filter((f) => f.session.toLowerCase() === name.toLowerCase());
    if (own.some((f) => isCompaction(f) && f.head === spell)) return false;
    const lastHour = own.filter((f) => (f.action === "message" || f.action === "restart") && f.at > this.now - 60 * 60_000);
    if (lastHour.length >= this.settings.capPerHour) return false;
    if (this.dry) {
      this.act(`compact ${name}`);
      return true;
    }
    try {
      await this.deps.sessions.compact(name);
    } catch (error) {
      this.report.notes.push(`${name}: not compacted (${(error as Error).message})`);
      return false;
    }
    this.log({
      ...this.fixFields(entry, name, undefined),
      head: spell,
      cause: "unclassified",
      action: "message",
      what: `typed /compact into ${name}`,
      outcome: "pending",
    });
    entry.lastFixAt = this.now;
    this.act(`compact ${name}`);
    return true;
  }

  /** The fix log entries of one session and cause. */
  private fixesOf(session: string, cause: StallCause): StallFix[] {
    return this.state.stallFixes.filter((f) => f.session.toLowerCase() === session.toLowerCase() && f.cause === cause);
  }

  private pendingMessages(session: string): StallFix[] {
    return this.fixesOf(session, "review-finding").filter((f) => f.action === "message" && f.outcome === "pending");
  }

  private log(fix: StallFix): void {
    if (!this.dry) this.state.stallFixes.push(fix);
  }

  private fixFields(entry: StallEntry, session: string, pull: StallPull | undefined): Pick<StallFix, "at" | "session" | "track" | "ticket" | "pr" | "head"> {
    return {
      at: this.now,
      session,
      track: entry.track,
      ...(entry.ticket !== undefined ? { ticket: entry.ticket } : {}),
      ...(pull !== undefined ? { pr: pull.pr, head: pull.head } : {}),
    };
  }

  /**
   * A worker idle past the threshold on a review that asks for changes: one
   * fixed message per head, within the hourly cap, until `stopAfter` messages
   * did not clear it; then it is raised to the owner and gets no more.
   * Returns whether the message went out (or would, in a dry run).
   */
  private async fixReviewFinding(entry: StallEntry, session: SessionView, activity: SessionActivity, pull: StallPull): Promise<boolean> {
    const name = session.record.name;
    const fixes = this.fixesOf(name, "review-finding");
    const raised = fixes.findLast((f) => f.action === "raise" && f.outcome === "raised");
    if (raised !== undefined) {
      this.raise(entry, session, activity, stopText(name, pull.pr, raised.count ?? 1), null);
      return false;
    }
    const pending = this.pendingMessages(name);
    if (pending.length >= this.settings.stopAfter) {
      const n = pending.length;
      if (!this.dry) {
        for (const fix of pending) {
          fix.outcome = "not-cleared";
          fix.outcomeAt = this.now;
        }
      }
      this.log({
        ...this.fixFields(entry, name, pull),
        cause: "review-finding",
        action: "raise",
        what: `raised ${name} to Health after ${n} automatic message(s)`,
        outcome: "raised",
        count: n,
      });
      this.raise(entry, session, activity, stopText(name, pull.pr, n), `raise ${name} (review-finding) to System > Health after ${n} automatic message(s)`);
      return false;
    }
    if (!this.settings.autoFix) return false;
    // One message per head, whatever came of it.
    if (fixes.some((f) => f.action === "message" && f.head === pull.head)) return false;
    // The manager settles a finding on this head, and the worker was told to leave it: this message would say to fix or contest it.
    if (keptOnHead(this.state.sent, pull.pr, pull.head)) return false;
    const lastHour = fixes.filter((f) => f.action === "message" && f.at > this.now - 60 * 60_000);
    if (lastHour.length >= this.settings.capPerHour) return false;
    // Someone may have typed since the classification: the message would send their line with it.
    const screen = await this.deps.sessions.readScreen(name, { styles: true });
    if (screen === undefined || this.screenFor(session.record).reader.typedText(screen) !== undefined) {
      this.report.notes.push(`${name}: its screen could not be read or shows a typed line; no message sent`);
      return false;
    }
    const sha7 = pull.head.slice(0, 7);
    const minutes = Math.floor((this.now - entry.since) / 60_000);
    const text = reviewFindingText(pull.pr, sha7, minutes);
    if (!this.dry) {
      try {
        await this.deps.sessions.send(name, text);
      } catch (error) {
        this.report.notes.push(`${name}: the message could not be sent (${(error as Error).message}); tried again next run`);
        return false;
      }
      this.log({
        ...this.fixFields(entry, name, pull),
        cause: "review-finding",
        action: "message",
        what: `sent ${name} a message to settle the review findings on ${pull.pr} at ${sha7}`,
        outcome: "pending",
      });
      entry.lastFixAt = this.now;
    }
    this.act(`send ${name} a message to settle the review findings on ${pull.pr}`);
    return true;
  }

  /**
   * A worker stalled past the threshold on an API error: once its hook's
   * automatic retries of a retried error are spent, it is restarted once per
   * run of failures with its conversation, within the hourly cap, until
   * `stopAfter` restarts; then, or when the restart did not get it past that
   * run, or when Klyro could not restart it, it is raised to the owner.
   * `head` is the run of failures' start, as the entry keeps it.
   */
  private async fixApiError(entry: StallEntry, session: SessionView, activity: SessionActivity, head: string): Promise<void> {
    const name = session.record.name;
    const failure = activity.failure;
    const what = API_ERRORS[failure?.error ?? "unknown"].what;
    const fixes = this.fixesOf(name, "api-error");
    const raised = fixes.findLast((f) => f.action === "raise" && f.outcome === "raised");
    if (raised !== undefined) {
      const text = raised.count !== undefined ? restartedText(name, what, raised.count) : couldNotRestartText(name, what);
      this.raise(entry, session, activity, text, null);
      return;
    }
    const error = failure?.error;
    if (failure === undefined || error === undefined || API_ERRORS[error].group !== "retried" || failure.retries < RETRY_WAITS_MS.length) return;
    const restarts = fixes.filter((f) => f.action === "restart");
    // The restart did not get it past this run of failures.
    const same = restarts.findLast((f) => f.head === head);
    if (same !== undefined) {
      if (!this.dry) {
        same.outcome = "not-cleared";
        same.outcomeAt = this.now;
      }
      this.raiseApiError(entry, session, activity, head, what, restarts.length);
      return;
    }
    if (restarts.length >= this.settings.stopAfter) {
      this.raiseApiError(entry, session, activity, head, what, restarts.length);
      return;
    }
    const restorer = this.deps.restorer;
    if (!this.settings.autoFix || restorer === undefined) return;
    const lastHour = this.state.stallFixes.filter(
      (f) => f.session.toLowerCase() === name.toLowerCase() && (f.action === "message" || f.action === "restart") && f.at > this.now - 60 * 60_000,
    );
    if (lastHour.length >= this.settings.capPerHour) return;
    if (this.dry) {
      this.act(`restart ${name} with its conversation (${what})`);
      return;
    }
    await this.restartWorker(entry, session, activity, head, what, error, restorer);
  }

  /**
   * Restarts a worker the steps above let through: reads its screen again, so
   * a line typed since the classification is never lost to the kill, builds
   * the restore's start with the restart prompt, and restarts it.
   */
  private async restartWorker(
    entry: StallEntry,
    session: SessionView,
    activity: SessionActivity,
    head: string,
    what: string,
    error: ApiErrorWord,
    restorer: Pick<SessionRestore, "resumeStart">,
  ): Promise<void> {
    const name = session.record.name;
    const screen = await this.deps.sessions.readScreen(name, { styles: true });
    if (screen === undefined) {
      this.report.notes.push(`${name}: its screen could not be read; not restarted`);
      return;
    }
    const { reader, runtimeName } = this.screenFor(session.record);
    if (reader.typedText(screen) !== undefined) {
      const text = needsYouText("unsent-prompt", name, Math.floor((this.now - entry.since) / 60_000), runtimeName);
      // Only the owner can send or clear what is typed there.
      if (text !== undefined) this.raise(entry, session, activity, text, undefined, true);
      return;
    }
    const built = await restorer.resumeStart(session.record);
    if ("fail" in built) {
      this.report.notes.push(`${name}: Klyro could not restart it (${built.fail})`);
      this.raiseApiError(entry, session, activity, head, what, undefined);
      return;
    }
    let outcome: ResumeOutcome;
    try {
      outcome = await this.deps.sessions.restart(name, session.record.startedAt, Number(head), { ...built.start, prompt: restartPrompt(error) });
    } catch (thrown) {
      if (thrown instanceof LockTimeoutError) {
        this.report.notes.push(`${name}: the sessions lock is held; the restart is tried again next run`);
        return;
      }
      // `restart` throws only from the sessions lock: taking it, before any kill, or releasing it, after a
      // kill that may have happened. Logged as a not-cleared restart, so stopAfter and the same-run check count it.
      this.report.notes.push(`${name}: Klyro could not restart it (${(thrown as Error).message})`);
      this.logRestart(entry, name, head, what, "not-cleared");
      this.raiseApiError(entry, session, activity, head, what, undefined);
      return;
    }
    this.settleRestart(entry, session, activity, head, what, outcome);
  }

  /** Notes, logs and raises what `SessionService.restart` returned. */
  private settleRestart(entry: StallEntry, session: SessionView, activity: SessionActivity, head: string, what: string, outcome: ResumeOutcome): void {
    const name = session.record.name;
    switch (outcome.kind) {
      case "not-gone":
        this.report.notes.push(`${name}: it was stopped or started again meanwhile; not restarted`);
        return;
      case "not-stalled":
        this.report.notes.push(`${name}: it is no longer stalled on that run of failures; not restarted`);
        return;
      case "kill-failed":
      case "prepare-failed":
        this.report.notes.push(`${name}: Klyro could not ${outcome.kind === "kill-failed" ? "stop it to restart it" : "prepare it for a restart"} (${outcome.message})`);
        this.raiseApiError(entry, session, activity, head, what, undefined);
        return;
      case "tmux-failed":
        this.report.notes.push(`${name}: tmux could not start it again (${outcome.message})`);
        this.logRestart(entry, name, head, what, "not-cleared");
        this.raiseApiError(entry, session, activity, head, what, undefined);
        return;
      case "record-failed":
        this.report.notes.push(`${name}: restarted, but its record was not updated (${outcome.message})`);
        break;
      case "started":
        break;
    }
    this.logRestart(entry, name, head, what, "pending");
    entry.lastFixAt = this.now;
    this.act(`restart ${name} with its conversation (${what})`);
  }

  /** Logs a restart that killed the session: `pending`, or `not-cleared` when it did not start again. */
  private logRestart(entry: StallEntry, name: string, head: string, what: string, outcome: "pending" | "not-cleared"): void {
    this.log({
      ...this.fixFields(entry, name, undefined),
      head,
      cause: "api-error",
      action: "restart",
      what: `restarted ${name} with its conversation after ${what}`,
      outcome,
      ...(outcome === "not-cleared" ? { outcomeAt: this.now } : {}),
    });
  }

  /** Raises an api-error to the owner: after `count` restarts, or, with no count, because Klyro could not restart it. */
  private raiseApiError(entry: StallEntry, session: SessionView, activity: SessionActivity, head: string, what: string, count: number | undefined): void {
    const name = session.record.name;
    const restarted = count !== undefined;
    this.log({
      ...this.fixFields(entry, name, undefined),
      head,
      cause: "api-error",
      action: "raise",
      what: restarted ? `raised ${name} to Health after ${count} restart(s)` : `raised ${name} to Health: Klyro could not restart it`,
      outcome: "raised",
      ...(restarted ? { count } : {}),
    });
    const text = restarted ? restartedText(name, what, count) : couldNotRestartText(name, what);
    const action = restarted ? `raise ${name} (api-error) to System > Health after ${count} restart(s)` : `raise ${name} (api-error) to System > Health: Klyro could not restart it`;
    this.raise(entry, session, activity, text, action);
  }

  /**
   * Tells the track's manager of a worker's review-finding (once per head,
   * and not when the clerk's review-stuck event already named that head) or
   * unsent line (once per episode). The detail holds Klyro-made names, refs
   * and SHAs only, never the typed text.
   */
  private async reportStall(entry: StallEntry, name: string, pull: StallPull | undefined, sent: boolean): Promise<void> {
    const cause = entry.cause;
    let key = `stall:unsent-prompt:${name.toLowerCase()}:${entry.since}`;
    if (pull !== undefined) {
      key = `stall:review-finding:${name.toLowerCase()}:${pull.head}`;
      // The clerk keys review-stuck by head, with `:<markAt>` after new review activity (clerk.ts watchReview).
      const stuck = `review-stuck:${pull.pr.toLowerCase()}:${pull.head}`;
      if (Object.keys(this.state.sent).some((k) => k === stuck || k.startsWith(`${stuck}:`))) return;
    }
    if (this.state.sent[key] !== undefined) return;
    const minutes = Math.floor((this.now - entry.since) / 60_000);
    const who = `${name} (${entry.ticket ?? entry.track})`;
    const peek = `\`klyro session peek ${name}\``;
    let detail: string;
    if (pull === undefined) {
      detail = `${who} has been idle ${minutes} min with a line typed in its prompt and not sent. Klyro never sends or shows someone else's typing. Peek with ${peek} and ask the owner to send or clear the line; a \`klyro session send\` now would join that line.`;
    } else {
      const on = `${who} has been idle ${minutes} min on ${pull.pr}, which has changes requested on ${pull.head.slice(0, 7)}.`;
      detail = sent
        ? `${on} Klyro sent it one message to settle each finding. If it stays idle, peek with ${peek} and send it its next step.`
        : `${on} Klyro sent it no message. Peek with ${peek}, then tell it to settle each finding with \`klyro session send ${name} "<text>"\`.`;
    }
    const event: NewEvent = {
      type: "stall",
      ...(entry.ticket !== undefined ? { ticket: entry.ticket } : {}),
      ...(pull !== undefined ? { pr: pull.pr } : {}),
      session: name,
      detail,
    };
    this.act(`tell the manager of ${entry.track} that ${name} is stalled (${cause})`);
    if (this.dry) return;
    this.state.sent[key] = this.now;
    try {
      await this.deps.events.append(parseTicketRef(entry.track), [event]);
      this.report.events += 1;
    } catch (error) {
      this.state.outbox.push({ track: entry.track, event: { ...event } });
      this.report.notes.push(`${entry.track}: the stall event for ${name} could not be written (${(error as Error).message}); retried next run`);
    }
    this.log({ ...this.fixFields(entry, name, pull), cause, action: "report", what: `told the manager of ${entry.track} that ${name} is stalled (${cause})`, outcome: "reported" });
  }

  private async watchTrack(track: WatchedTrack): Promise<void> {
    const key = `track:${track.name.toLowerCase()}`;
    const facts = this.facts.get(track.name.toLowerCase());
    const entry = this.state.watchdog[key];
    if (track.paused || facts?.closed === true) {
      if (entry !== undefined) await this.drop(key, entry, `${track.name} is paused or closed`);
      return;
    }
    // Not read this run: nothing is known, so nothing changes.
    if (facts === undefined) return this.keepUnbriefed(track.name, entry);
    if (facts.startable >= facts.floor) {
      if (entry !== undefined) await this.drop(key, entry, `${track.name} is no longer short of startable tickets`);
      return;
    }
    const briefable = await this.withoutAsked(track.name, facts.briefable);
    // The decisions could not be read: nothing is known, so nothing changes.
    if (briefable === undefined) return this.keepUnbriefed(track.name, entry);
    if (briefable.length === 0) {
      if (entry !== undefined) await this.drop(key, entry, `${track.name} has no new ticket its manager can brief`);
      return;
    }
    // An entry from before Klyro told the manager covers no ticket, so the question it asked the owner is withdrawn here.
    if (entry !== undefined && !coversAll(entry.head, briefable)) {
      const reason = entry.decision === undefined ? `${track.name} has a new ticket to brief` : "Klyro tells the track's manager instead";
      if (!(await this.drop(key, entry, reason))) return;
    }
    let current = this.state.watchdog[key];
    if (current === undefined) {
      current = { cause: "ready-short", ownerOnly: false, track: track.name, since: this.now, head: readyShortHead(briefable), fixes: 0 };
      this.state.watchdog[key] = current;
    }
    await this.nudgeManager(track.name, facts, briefable, current);
  }

  /**
   * Deletes a track entry, first withdrawing the decision an older Klyro
   * posted for it while that is open.
   * Returns false, keeping the entry, when the withdraw failed.
   */
  private async drop(key: string, entry: StallEntry, reason: string): Promise<boolean> {
    const inbox = this.deps.inbox;
    if (entry.decision !== undefined && inbox !== undefined) {
      try {
        const decision = await inbox.store.get(entry.decision);
        if (decision.status === "open") {
          if (!this.dry) await inbox.store.withdraw(entry.decision, reason);
          this.act(`withdraw ${entry.decision} (${reason})`);
        }
      } catch (error) {
        if (!(error instanceof DecisionNotFoundError)) {
          this.report.notes.push(`${entry.decision}: could not be withdrawn (${(error as Error).message}); tried again next run`);
          return false;
        }
      }
    }
    delete this.state.watchdog[key];
    return true;
  }

  /** The tickets no open decision names: one that waits for the owner's answer is not the manager's to brief yet. Undefined when the decisions could not be read. */
  private async withoutAsked(track: string, briefable: readonly string[]): Promise<readonly string[] | undefined> {
    const inbox = this.deps.inbox;
    if (inbox === undefined || briefable.length === 0) return briefable;
    try {
      this.asked ??= inbox.store.list({ status: "open" }).then((open) => new Set(open.map((d) => d.posted.ticket?.toLowerCase())));
      const asked = await this.asked;
      return briefable.filter((t) => !asked.has(t.toLowerCase()));
    } catch (error) {
      this.report.notes.push(`${track}: its open decisions could not be read (${errorReason(error)}); its new tickets are checked again next run`);
      return undefined;
    }
  }

  /**
   * Tells the manager once to brief these tickets, and again only for a new
   * one, after the track has been short and the manager idle for the
   * threshold. When the manager is idle for the threshold again after that,
   * the Health page says so. The owner is never asked: keeping the floor is
   * the manager's work.
   */
  private async nudgeManager(track: string, facts: TrackFacts, briefable: readonly string[], entry: StallEntry): Promise<void> {
    const manager = this.idleManager(track, entry);
    if (manager === undefined) return;
    const { name, activity } = manager;
    const minutes = Math.floor((this.now - activity.since) / 60_000);
    const refs = refList(briefable);
    const short = `${facts.startable} startable ticket${facts.startable === 1 ? "" : "s"}, below the floor of ${facts.floor}`;
    if (entry.lastFixAt !== undefined) return this.raiseUnbriefed(track, entry, manager, refs);
    this.act(`tell the manager of ${track} to brief ${refs}`);
    if (this.dry) return;
    const event: NewEvent = {
      type: "ready-low",
      detail: `${short}; you have been idle ${minutes} min and these new tickets have no brief: ${refs}. Brief them now. If one needs the owner's answer first, post a decision that names it as its ticket`,
    };
    try {
      await this.deps.events.append(parseTicketRef(track), [event]);
    } catch (error) {
      this.report.notes.push(`${track}: its manager could not be told to brief more tickets (${(error as Error).message}); tried again next run`);
      return;
    }
    this.report.events += 1;
    entry.lastFixAt = this.now;
    this.log({ ...this.fixFields(entry, name, undefined), cause: "ready-short", action: "report", what: `told the manager of ${track} to brief more tickets`, outcome: "reported" });
  }

  /** The track's manager once it has been idle for the threshold since the entry was made or, later, since it was told. */
  private idleManager(track: string, entry: StallEntry): { readonly name: string; readonly activity: SessionActivity } | undefined {
    const manager = this.sessions.find((s) => s.record.role === "manager" && s.record.ref.toLowerCase() === track.toLowerCase() && LIVE.has(s.state));
    const activity = manager?.activity;
    if (manager === undefined || activity === undefined || activity.state !== "idle") return undefined;
    if (this.now - Math.max(entry.lastFixAt ?? entry.since, activity.since) < this.thresholdMs) return undefined;
    return { name: manager.record.name, activity };
  }

  /** Writes the item in System > Health for a manager that did not brief after it was told; written again on every run while it stands. */
  private raiseUnbriefed(track: string, entry: StallEntry, { name, activity }: { readonly name: string; readonly activity: SessionActivity }, refs: string): void {
    if (entry.raisedAt === undefined) this.act(`raise ${name} (ready-short) to System > Health`);
    entry.raisedAt ??= this.now;
    this.state.escalated[managerKey(`stall:ready-short:${name.toLowerCase()}`)] = {
      kind: "stall",
      track,
      session: name,
      state: activity.state,
      since: activity.since,
      at: entry.raisedAt,
      text: `${name} has been idle ${Math.floor((this.now - activity.since) / 60_000)} min and has not briefed ${refs}, although Klyro told it to; ${track} is below its ready floor`,
    };
  }

  /** Keeps an item already on the Health page on a run that could not read the track or its decisions: the session watch clears them all first. */
  private keepUnbriefed(track: string, entry: StallEntry | undefined): void {
    if (entry?.raisedAt === undefined) return;
    const manager = this.idleManager(track, entry);
    if (manager !== undefined) this.raiseUnbriefed(track, entry, manager, "its new tickets");
  }
}
