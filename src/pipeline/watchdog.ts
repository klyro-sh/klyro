import { createHash } from "node:crypto";
import type { Clock } from "../clock.js";
import { configSchema, type KlyroConfig } from "../config.js";
import type { Inbox } from "../decisions/inbox.js";
import { MAX_FACT } from "../decisions/model.js";
import { DecisionNotFoundError } from "../decisions/store.js";
import type { EventBus } from "../events/bus.js";
import type { SessionActivity } from "../sessions/activity.js";
import { SECRET_PATTERNS } from "../sessions/report.js";
import type { SessionService, SessionState, SessionView } from "../sessions/service.js";
import { safeText } from "../text.js";
import { parseIssueRef } from "../tickets/ref.js";
import type { ClerkState, StallCause, StallEntry } from "./state.js";

/**
 * The stall watchdog (SPEC "Stall watchdog"): once per clerk run it decides
 * which worker and manager sessions should be working, and names why each
 * one is not. Code only: no model call, no GitHub call, no key typed into a
 * session and no event. It acts only where the owner alone can help, or
 * where nothing can be named: a "Needs you" item, one decision per short
 * track, or a health issue. The automatic fixes come later (klyro-sh/klyro#142).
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
  /** The session's screen, or undefined when it could not be read. */
  readonly screen: string | undefined;
  /** A worker's ticket; undefined for a manager or a ticket the clerk never read. */
  readonly ticket?: StallTicket | undefined;
  /** A manager's events after its cursor. */
  readonly waiting: number;
}

/** Claude Code's permission dialog. */
const PERMISSION_PROMPT = /Do you want to (proceed|make this edit|create|allow)|needs your permission/i;
const USAGE_LIMIT = /usage limit reached|you've hit your (usage )?limit|limit will reset at/i;
const GH_LOGIN = /gh auth login|HTTP 401: Bad credentials|No GitHub token: set GITHUB_TOKEN/;
/** Klyro's own refusal of an answer that must be signed (src/web/server.ts). */
const PASSKEY = /needs your passkey/;

/** A trimmed line of 10 or more U+2500 and nothing else: the prompt box's border. */
const RULE = /^─{10,}$/;
/** A prompt line, after its leading spaces: `>` or U+276F, then a space or the end of the line. */
const PROMPT_MARK = /^[>❯](?:[  ]|$)/;

/** The screen's lines, without the blank ones tmux pads its bottom with. */
function screenRows(screen: string): string[] {
  const rows = screen.split(/\r?\n/);
  while (rows.length > 0 && (rows[rows.length - 1] ?? "").trim() === "") rows.pop();
  return rows;
}

function bottom(screen: string | undefined, n: number): string {
  return screen === undefined ? "" : screenRows(screen).slice(-n).join("\n");
}

function lastNonBlank(screen: string | undefined, n: number): string {
  return screen === undefined ? "" : screenRows(screen).filter((l) => l.trim() !== "").slice(-n).join("\n");
}

/**
 * Where Claude Code's input box is in the last 25 lines: the rule line above
 * the prompt line and the rule line below, as indexes into the screen's
 * lines. The lower rule must be at most 6 lines below the prompt line.
 */
export function promptBox(screen: string): { readonly top: number; readonly bottom: number } | undefined {
  const rows = screenRows(screen);
  const from = Math.max(0, rows.length - 25);
  for (let top = rows.length - 2; top >= from; top--) {
    if (!RULE.test((rows[top] ?? "").trim()) || !PROMPT_MARK.test((rows[top + 1] ?? "").trimStart())) continue;
    const prompt = top + 1;
    for (let end = prompt + 1; end <= prompt + 6 && end < rows.length; end++) {
      if (RULE.test((rows[end] ?? "").trim())) return { top, bottom: end };
    }
    return undefined;
  }
  return undefined;
}

/**
 * The text typed and not sent in the input box, or undefined for an empty
 * box, Claude Code's placeholder or a menu option. Used only to decide: it is
 * never stored, shown or sent.
 */
export function typedPromptText(screen: string): string | undefined {
  const box = promptBox(screen);
  if (box === undefined) return undefined;
  const rows = screenRows(screen).slice(box.top + 1, box.bottom);
  const first = (rows[0] ?? "").trimStart().replace(/^[>❯][  ]?/, "");
  const text = [first, ...rows.slice(1)]
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .join(" ")
    .trim();
  if (text === "" || text.startsWith('Try "') || /^[0-9]\. /.test(text)) return undefined;
  return text;
}

/** Whether the session should be working now: a worker on its ticket, or a manager with events to handle. */
function shouldWork(input: Omit<StallInput, "screen">): boolean {
  const { role, activity, ticket } = input;
  if (activity.state === "working" || activity.state === "retrying" || activity.state === "exited" || activity.state === "gone") return false;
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
  const state = activity.state;
  if (state === "needs-trust") return { cause: "folder-trust", ownerOnly: true };
  if (state === "waiting-permission" && (PERMISSION_PROMPT.test(bottom(screen, 25)) || /permission/i.test(activity.detail ?? ""))) {
    return { cause: "permission-prompt", ownerOnly: true };
  }
  if (state === "waiting-permission" || state === "waiting-input") return { cause: "menu", ownerOnly: false };
  if (state === "stalled" && activity.failure?.ownerOnly === true) return { cause: "owner-error", ownerOnly: true };
  const tail = lastNonBlank(screen, 15);
  if ((state === "stalled" || state === "idle") && USAGE_LIMIT.test(tail)) return { cause: "usage-limit", ownerOnly: true };
  if (state === "stalled") return { cause: "api-error", ownerOnly: false };
  if (state === "idle") {
    if (GH_LOGIN.test(tail)) return { cause: "gh-login", ownerOnly: true };
    if (PASSKEY.test(tail)) return { cause: "passkey", ownerOnly: true };
    if (screen !== undefined && typedPromptText(screen) !== undefined) return { cause: "unsent-prompt", ownerOnly: role === "manager" };
    if (role === "worker" && ticket?.status === "review" && ticket.pull?.changesRequested === true) return { cause: "review-finding", ownerOnly: false };
  }
  return { cause: "unclassified", ownerOnly: false };
}

/** The line that replaces one that looks like a token or key. */
const HIDDEN_LINE = "(line hidden: it looks like a token or key)";

/** Screen lines that may show a secret; such a line is never stored or shown. SECRET_PATTERNS match as literal substrings. */
export const SCREEN_SECRET_PATTERNS: readonly { test(line: string): boolean }[] = [
  ...SECRET_PATTERNS.map((p) => ({ test: (line: string) => line.includes(p) })),
  /sk-ant-/,
  /\bsk-[A-Za-z0-9]/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abprs]-/,
  /Bearer /,
  /Authorization:/i,
  /[A-Za-z0-9+/=_-]{32,}/,
];

/** The narrowest screen a wrapped row is looked for on: sessions start 200 columns wide. */
const WRAP_MIN_WIDTH = 80;

/** `text` cut to `max` UTF-16 units, ending with U+2026 when cut, never in the middle of a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let head = text.slice(0, max - 1);
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return `${head}…`;
}

/**
 * The last 10 non-blank lines of a screen, for the owner: the input box, any
 * private key block and every line that looks like a token or key are
 * replaced first; each line is escaped and cut to 200 UTF-16 units.
 */
export function screenLines(screen: string | undefined): string {
  if (screen === undefined) return "(the screen could not be read)";
  let rows = screenRows(screen);
  const box = promptBox(screen);
  if (box !== undefined) rows = [...rows.slice(0, box.top), "(prompt line hidden)", ...rows.slice(box.bottom + 1)];
  const out: string[] = [];
  // The row each `out` entry came from; undefined for a private key block's one line.
  const source: (string | undefined)[] = [];
  for (let i = 0; i < rows.length; i++) {
    const line = rows[i] ?? "";
    if (line.includes("BEGIN") && line.includes("PRIVATE KEY")) {
      let end = i + 1;
      while (end < rows.length && !((rows[end] ?? "").includes("END") && (rows[end] ?? "").includes("PRIVATE KEY"))) end++;
      out.push("(lines hidden: a private key)");
      source.push(undefined);
      i = end;
      continue;
    }
    out.push(SCREEN_SECRET_PATTERNS.some((p) => p.test(line)) ? HIDDEN_LINE : line);
    source.push(line);
  }
  // A token the session's own output wrapped across rows. Hide both rows when only their join looks secret, and
  // hide the row after a hidden row that reaches the screen's width: it may hold the rest of that token.
  const width = Math.max(0, ...rows.map((r) => r.trimEnd().length));
  for (let i = 0; i + 1 < out.length; i++) {
    const [a, b] = [source[i], source[i + 1]];
    if (a === undefined || b === undefined || b.trim() === "") continue;
    const [hiddenA, hiddenB] = [out[i] === HIDDEN_LINE, out[i + 1] === HIDDEN_LINE];
    const tail = hiddenA && !hiddenB && width >= WRAP_MIN_WIDTH && a.trimEnd().length >= width;
    const split = !hiddenA && !hiddenB && SCREEN_SECRET_PATTERNS.some((p) => p.test(a + b.trimStart()));
    if (tail || split) {
      out[i] = HIDDEN_LINE;
      out[i + 1] = HIDDEN_LINE;
    }
  }
  return out
    .filter((l) => l.trim() !== "")
    .slice(-10)
    .map((l) => cut(safeText(l.trimEnd()), 200))
    .join(" | ");
}

/** The owner's "Needs you" text for a cause only they can clear; fixed words, no screen text. */
function needsYouText(cause: StallCause, session: string, minutes: number): string | undefined {
  switch (cause) {
    case "permission-prompt":
      return `${session} has waited ${minutes} min on a Claude Code permission prompt that only you can allow or refuse; open its terminal and answer it`;
    case "usage-limit":
      return `${session} stopped at the Claude usage limit ${minutes} min ago; once it resets, open its terminal and tell it to carry on`;
    case "gh-login":
      return `${session} needs a GitHub login; run gh auth login in a terminal, then open its terminal and tell it to carry on`;
    case "passkey":
      return `${session} waits for your passkey; sign the waiting answer on the localhost Decisions page`;
    case "unsent-prompt":
      return `${session} has had a line typed in its prompt and not sent for ${minutes} min; open its terminal and send or clear it`;
    default:
      return undefined;
  }
}

/** What a track read this run says about its startable tickets. */
export interface TrackFacts {
  readonly closed: boolean;
  /** The count the clerk passes to `readyFloor`. */
  readonly startable: number;
  readonly floor: number;
  /** Open `new` tickets with no status problem and no open or unread blocker, in sub-issue order. */
  readonly briefable: readonly { readonly ref: string; readonly title: string }[];
}

/** A registered track: its name as `owner/repo#n` and whether it is paused. */
export interface WatchedTrack {
  readonly name: string;
  readonly paused: boolean;
}

export interface WatchdogDeps {
  readonly sessions: Pick<SessionService, "readScreen">;
  readonly events: Pick<EventBus, "read" | "cursor">;
  readonly inbox?: Pick<Inbox, "post" | "store">;
  readonly clock: Clock;
  readonly dryRun?: boolean;
  readonly watchdog?: KlyroConfig["watchdog"];
}

export interface WatchdogReport {
  readonly actions: string[];
  readonly notes: string[];
}

const LIVE: ReadonlySet<SessionState> = new Set(["running", "needs-trust", "needs-attention"]);
/** A manager in one of these states already shows on the Now page at once (src/web/views.ts): the watchdog only records it. */
const MANAGER_SHOWN: ReadonlySet<string> = new Set(["waiting-permission", "waiting-input", "quiet", "stalled"]);

/** The base id of the ready-short decision for a track. */
export function readyShortBase(track: string): string {
  return `stall-ready-${createHash("sha256").update(track.toLowerCase()).digest("hex").slice(0, 10)}`;
}

function readyShortDigest(facts: TrackFacts): string {
  const refs = facts.briefable.map((t) => t.ref.toLowerCase()).sort().join(",");
  return createHash("sha256").update(`${facts.startable}|${facts.floor}|${refs}`).digest("hex").slice(0, 12);
}

/** The evidence line that lists the briefable tickets, within MAX_FACT. */
function briefableFact(briefable: TrackFacts["briefable"]): string {
  const items = briefable.slice(0, 10).map((t) => `${t.ref} ${cut(safeText(t.title), 120)}`);
  let more = briefable.length - items.length;
  for (;;) {
    const fact = `New tickets with no open blocker: ${items.join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
    if (fact.length <= MAX_FACT || items.length <= 1) return cut(fact, MAX_FACT);
    items.pop();
    more += 1;
  }
}

/** Runs the watchdog once; the clerk calls it after the trust watch, before it writes its state. */
export async function watchStalls(
  deps: WatchdogDeps,
  state: ClerkState,
  report: WatchdogReport,
  sessions: readonly SessionView[],
  tracks: readonly WatchedTrack[],
  facts: ReadonlyMap<string, TrackFacts>,
): Promise<void> {
  await new Watchdog(deps, state, report, sessions, tracks, facts).run();
}

class Watchdog {
  private readonly thresholdMs: number;

  constructor(
    private readonly deps: WatchdogDeps,
    private readonly state: ClerkState,
    private readonly report: WatchdogReport,
    private readonly sessions: readonly SessionView[],
    private readonly tracks: readonly WatchedTrack[],
    private readonly facts: ReadonlyMap<string, TrackFacts>,
  ) {
    const settings = deps.watchdog ?? configSchema.shape.watchdog.parse(undefined);
    this.thresholdMs = settings.thresholdMinutes * 60_000;
  }

  private get now(): number {
    return this.deps.clock.now();
  }

  private get dry(): boolean {
    return this.deps.dryRun === true;
  }

  private act(line: string): void {
    this.report.actions.push(`${this.dry ? "would " : ""}${line}`);
  }

  private track(name: string | undefined): WatchedTrack | undefined {
    if (name === undefined) return undefined;
    return this.tracks.find((t) => t.name.toLowerCase() === name.toLowerCase());
  }

  async run(): Promise<void> {
    const kept = new Set<string>();
    for (const session of this.sessions) await this.watchSession(session, kept);
    for (const key of Object.keys(this.state.watchdog)) if (key.startsWith("session:") && !kept.has(key)) delete this.state.watchdog[key];
    for (const track of this.tracks) await this.watchTrack(track);
    // A track no longer registered.
    for (const [key, entry] of Object.entries(this.state.watchdog)) {
      if (key.startsWith("track:") && this.track(entry.track) === undefined) await this.drop(key, entry, `${entry.track} is no longer registered`);
    }
  }

  /** Classifies one session, keeps its entry and acts once the threshold passed. Adds its key to `kept` while it has one. */
  private async watchSession(session: SessionView, kept: Set<string>): Promise<void> {
    const { record, activity } = session;
    if ((record.role !== "worker" && record.role !== "manager") || !LIVE.has(session.state) || activity === undefined) return;
    const role = record.role;
    const key = `session:${record.name.toLowerCase()}`;
    const ticket = role === "worker" ? this.state.tickets[record.ref.toLowerCase()] : undefined;
    const track = this.track(role === "manager" ? record.ref : (ticket?.track ?? record.track));
    if (track === undefined || track.paused || this.facts.get(track.name.toLowerCase())?.closed === true) return;
    let waiting = 0;
    if (role === "manager") {
      try {
        const ref = parseIssueRef(track.name);
        waiting = (await this.deps.events.read(ref, await this.deps.events.cursor(ref))).length;
      } catch (error) {
        this.report.notes.push(`${record.name}: its events could not be read (${(error as Error).message}); its stall entry is left as it was`);
        if (this.state.watchdog[key] !== undefined) kept.add(key);
        return;
      }
    }
    const input = { role, activity, ticket, waiting };
    if (!shouldWork(input)) return;
    // Read only for a session that should be working and is not.
    const screen = await this.deps.sessions.readScreen(record.name);
    const stall = classifyStall({ ...input, screen });
    if (stall === undefined) return;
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
    if (this.now - entry.since < this.thresholdMs) return;
    // The Now page already shows such a manager at once.
    if (role === "manager" && MANAGER_SHOWN.has(activity.state)) return;
    const text = stall.ownerOnly ? needsYouText(stall.cause, record.name, Math.floor((this.now - entry.since) / 60_000)) : undefined;
    if (text !== undefined) return this.raise(entry, session, activity, text);
    if (stall.cause === "unclassified" && entry.health === undefined) {
      entry.health = { at: this.now, lines: screenLines(screen), state: activity.state };
      this.act(`record ${record.name} as stalled (unclassified)`);
    }
  }

  /** Writes the session's one "Needs you" item, replacing the session watch's for it. Written again on every run while the cause stands. */
  private raise(entry: StallEntry, session: SessionView, activity: SessionActivity, text: string): void {
    const name = session.record.name;
    const key = `stall:${entry.cause}:${name.toLowerCase()}`;
    for (const [k, e] of Object.entries(this.state.escalated)) if (k !== key && e.session === name) delete this.state.escalated[k];
    if (entry.raisedAt === undefined) {
      entry.raisedAt = this.now;
      this.act(`raise ${name} (${entry.cause}) to Needs you`);
    }
    this.state.escalated[key] = {
      kind: "stall",
      track: entry.track,
      ...(entry.ticket !== undefined ? { ticket: entry.ticket } : {}),
      session: name,
      state: activity.state,
      since: activity.since,
      at: entry.raisedAt,
      text,
    };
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
    if (facts === undefined) return;
    if (!(facts.startable < facts.floor && facts.briefable.length > 0)) {
      if (entry !== undefined) {
        await this.drop(key, entry, facts.startable >= facts.floor ? `${track.name} is no longer short of startable tickets` : `${track.name} has no new ticket left to brief`);
      }
      return;
    }
    const head = readyShortDigest(facts);
    if (entry !== undefined && entry.head !== head && !(await this.drop(key, entry, `${track.name}'s startable count or new tickets changed`))) return;
    let current = this.state.watchdog[key];
    if (current === undefined) {
      current = { cause: "ready-short", ownerOnly: true, track: track.name, since: this.now, head, fixes: 0 };
      this.state.watchdog[key] = current;
    }
    await this.askReadyShort(track, facts, current);
  }

  /**
   * Deletes a track entry, withdrawing its decision first while it is open.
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

  /** Asks the owner once whether to brief more tickets, after the track and its idle manager have both waited the threshold. */
  private async askReadyShort(track: WatchedTrack, facts: TrackFacts, entry: StallEntry): Promise<void> {
    if (this.now - entry.since < this.thresholdMs || entry.decision !== undefined) return;
    const manager = this.sessions.find(
      (s) => s.record.role === "manager" && s.record.ref.toLowerCase() === track.name.toLowerCase() && LIVE.has(s.state),
    );
    const activity = manager?.activity;
    if (manager === undefined || activity === undefined || activity.state !== "idle" || this.now - activity.since < this.thresholdMs) return;
    const inbox = this.deps.inbox;
    if (inbox === undefined) {
      this.report.notes.push(`${track.name} is short of startable tickets, but there is no inbox to ask the owner in`);
      return;
    }
    const base = readyShortBase(track.name);
    try {
      const latest = await inbox.store.latest(base);
      if (latest !== undefined && latest.status === "open") {
        entry.decision = latest.posted.id;
        this.report.notes.push(`${track.name}: ${latest.posted.id} already asks the owner whether to brief more tickets`);
        return;
      }
      const content = this.readyShortQuestion(base, track.name, facts, manager.record.name, activity.since);
      if (this.dry) {
        this.act(`ask the owner ${base} (${track.name} is short)`);
        return;
      }
      const { decision } = await inbox.post(content, { clerk: true, fresh: true });
      entry.decision = decision.posted.id;
      this.act(`ask the owner ${decision.posted.id} (${track.name} is short)`);
    } catch (error) {
      this.report.notes.push(`${track.name}: the question whether to brief more tickets could not be posted (${(error as Error).message}); tried again next run`);
    }
  }

  /** The ready-short decision: fixed words, refs, counts, a time and escaped, cut titles as evidence. */
  private readyShortQuestion(base: string, track: string, facts: TrackFacts, manager: string, idleSince: number): Record<string, unknown> {
    const first = facts.briefable[0]?.ref ?? "";
    const minutes = Math.floor((this.now - idleSince) / 60_000);
    return {
      id: base,
      track,
      session: "clerk",
      kind: "decision",
      question: `Brief more tickets on ${track}? It has ${facts.startable} startable, below its floor of ${facts.floor}.`,
      why: `Only ${facts.startable} ticket(s) can start, below the track's floor of ${facts.floor}. ${facts.briefable.length} new ticket(s) have no brief, and the manager has been idle ${minutes} minutes without briefing them. Klyro cannot tell whether you want them built, so it asks once.`,
      evidence: [
        { fact: `Startable tickets: ${facts.startable}; readyFloor: ${facts.floor}`, source: `klyro track show ${track}` },
        { fact: briefableFact(facts.briefable), source: `klyro track show ${track}` },
        { fact: `${manager} has been idle since ${new Date(idleSince).toISOString()}`, source: "klyro session list" },
      ],
      options: [
        {
          id: "brief",
          label: "Brief the next ticket",
          effect: `The manager hears your answer and briefs ${first}, then readies it.`,
          example: `${first} moves to ready with a reviewed brief.`,
        },
        {
          id: "leave",
          label: "Leave the track short",
          effect: "Nothing is briefed. Klyro does not ask again until the startable count or the set of new tickets changes.",
          example: `${track} stays at ${facts.startable} startable.`,
        },
      ],
      recommended: "brief",
      recommendedBecause: "The track is below its floor and the only way on is a brief, which waits for your go-ahead.",
      meanwhile: "The manager stays idle on this track; workers on other tickets go on.",
    };
  }
}
