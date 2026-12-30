import { DAY } from "../clock.js";
import { type Decision, isTrustDecision } from "../decisions/model.js";
import { DecisionNotFoundError, type DecisionStore } from "../decisions/store.js";
import type { EventBus, KlyroEvent } from "../events/bus.js";
import { fileStamp } from "../fsutil.js";
import { isAnyClerkMergeQuestion } from "../pipeline/merge-hold.js";
import { isQuestionReminder } from "../pipeline/reminders.js";
import { changeIdentity, formatChangeRef, formatTicketRef, parseChangeRef, parseTicketRef, ticketIdentity, type TicketRef } from "../refs.js";
import { SAFE_NAME } from "../sessions/activity.js";
import type { EventItem, PushItem } from "./queue.js";
import { MINUTE } from "./transport.js";

/**
 * What the push notifier (notify.ts) reads: the open decisions and the event
 * logs of the registered tracks, each read again only once it changed, and
 * whether an item of the queue still stands by them.
 */

/** A decision folder or log that could not be read is read again after this, and the last look is written this often. */
export const AGAIN_MS = MINUTE;

export interface PushSourcesDeps {
  readonly decisions: Pick<DecisionStore, "ids" | "list" | "get">;
  readonly decisionsDir: string;
  /** The registered tracks. */
  readonly tracks: () => Promise<readonly TicketRef[]>;
  readonly events: Pick<EventBus, "read" | "fileFor">;
}

/** What was read of a folder or file, kept until its stamp changes. */
interface Kept<T> {
  readonly stamp: string;
  readonly readAt: number;
  /** Undefined when it could not be read. */
  readonly value: T | undefined;
  /** False when it, or a part of it, has to be read again though nothing changed. */
  readonly whole: boolean;
  readonly error?: unknown;
}

interface OpenDecision {
  readonly kind: "decision" | "merge";
  readonly at: string;
  readonly question: string;
  readonly trustFolder: boolean;
}

interface DecisionsRead {
  readonly open: ReadonlyMap<string, OpenDecision>;
  /** The ids whose file cannot be read. */
  readonly unread: ReadonlySet<string>;
}

/** An event with its refs in the form they are compared by, and the item it makes, if any. */
export interface LogEvent {
  readonly id: number;
  readonly at: string;
  readonly type: string;
  readonly ticket: string | undefined;
  readonly pr: string | undefined;
  readonly item: Omit<EventItem, "seen"> | undefined;
}

interface LogRead {
  readonly oldest: number;
  readonly newest: number;
  /** Only those of ENDING and those with an item. */
  readonly events: readonly LogEvent[];
}

/** The events that end an item, or may. */
const ENDING: ReadonlySet<string> = new Set(["merged", "ticket-closed", "pr-closed", "ci-failed"]);

export type Standing = "stands" | "ended" | "unread";

export class PushSources {

  private decisions: Kept<DecisionsRead> | undefined;
  /** By the track's identity. */
  private logs = new Map<string, Kept<LogRead>>();

  constructor(private readonly deps: PushSourcesDeps) {}

  /** Forgets what was read, so that the next read takes all of it anew. */
  forget(): void {
    this.decisions = undefined;
    this.logs = new Map();
  }

  /** The log of a track by its identity; undefined when it could not be read. */
  log(key: string): LogRead | undefined {
    return this.logs.get(key)?.value;
  }

  /** Why the decision folder or a log could not be read last. */
  errors(): unknown[] {
    return [this.decisions, ...this.logs.values()].flatMap((kept) => (kept !== undefined && kept.value === undefined ? [kept.error] : []));
  }

  decision(id: string): OpenDecision | undefined {
    return this.decisions?.value?.open.get(id);
  }

  /** Reads again what changed. Gives the registered tracks by their identity, and what is known of the decisions. */
  async read(noted: readonly string[], now: number): Promise<{ readonly tracks: ReadonlyMap<string, TicketRef>; readonly decisions: Kept<DecisionsRead> }> {
    const tracks = new Map((await this.deps.tracks()).map((ref) => [ticketIdentity(ref), ref]));
    const decisions = await readAgain(this.decisions, this.deps.decisionsDir, now, () => this.readDecisions(noted));
    const logs = new Map<string, Kept<LogRead>>();
    for (const [key, track] of tracks) {
      const { events } = this.deps;
      logs.set(key, await readAgain(this.logs.get(key), events.fileFor(track), now, async () => ({ value: logOf(track, await events.read(track)), whole: true })));
    }
    this.decisions = decisions;
    this.logs = logs;
    return { tracks, decisions };
  }

  private async readDecisions(noted: readonly string[]): Promise<{ value: DecisionsRead; whole: boolean }> {
    const { decisions } = this.deps;
    const listed = await decisions.list();
    const open = new Map(listed.filter((d) => d.status === "open").map((d) => [d.posted.id, openDecision(d)]));
    const known = new Set(listed.map((d) => d.posted.id));
    const unread = new Set<string>();
    // The ids after the list: one posted between the two is read here. `list` leaves out what it cannot read.
    for (const id of new Set([...(await decisions.ids()), ...noted])) {
      if (known.has(id)) continue;
      try {
        const decision = await decisions.get(id);
        if (decision.status === "open") open.set(id, openDecision(decision));
      } catch (error) {
        if (!(error instanceof DecisionNotFoundError)) unread.add(id);
      }
    }
    return { value: { open, unread }, whole: unread.size === 0 };
  }

  /** Whether what was read last still asks for the item. */
  standing(item: PushItem, now: number): Standing {
    if ("decision" in item) {
      const read = this.decisions?.value;
      if (read === undefined || read.unread.has(item.decision)) return "unread";
      return read.open.has(item.decision) ? "stands" : "ended";
    }
    const key = keyOf(item.track);
    const kept = key === undefined ? undefined : this.logs.get(key);
    // Not registered, or too old. An event written since the pass began is later than `now`, and stands.
    if (kept === undefined || now - Date.parse(item.at) >= DAY) return "ended";
    const log = kept.value;
    if (log === undefined) return "unread";
    const own = log.events.find((event) => event.id === item.event);
    // Missing below the oldest event, it was trimmed; anywhere else, or with another time, the log is not the one it came from.
    if (own === undefined ? !(item.event < log.oldest) : own.at !== item.at) return "ended";
    const ticket = keyOf(item.ticket);
    const pr = changeKeyOf(item.pr);
    const ends = ({ id, type, ...event }: LogEvent): boolean => {
      if (id <= item.event) return false;
      if (type === "merged" || type === "ticket-closed") return ticket !== undefined && event.ticket === ticket;
      return item.kind === "failed-checks" && (type === "pr-closed" || type === "ci-failed") && pr !== undefined && event.pr === pr;
    };
    return log.events.some(ends) ? "ended" : "stands";
  }
}

/** Whether `ms` passed since then. A time later than now says that the clock was set back, and nothing about its age. */
export const passed = (since: number, ms: number, now: number): boolean => since > now || now - since >= ms;

async function readAgain<T>(kept: Kept<T> | undefined, path: string, now: number, read: () => Promise<{ readonly value: T; readonly whole: boolean }>): Promise<Kept<T>> {
  // Before the read: a change during it then shows at the next pass.
  const stamp = await fileStamp(path);
  if (kept !== undefined && kept.stamp === stamp && (kept.whole || !passed(kept.readAt, AGAIN_MS, now))) return kept;
  try {
    return { stamp, readAt: now, ...(await read()) };
  } catch (error) {
    return { stamp, readAt: now, value: undefined, whole: false, error };
  }
}

const openDecision = (decision: Decision): OpenDecision => ({
  kind: isAnyClerkMergeQuestion(decision) ? "merge" : "decision",
  at: decision.postedAt,
  question: decision.posted.question,
  trustFolder: isTrustDecision(decision),
});

function logOf(track: TicketRef, events: readonly KlyroEvent[]): LogRead {
  const ids = events.map(({ id }) => id);
  const shown = formatTicketRef(track);
  return {
    // Of an empty log nothing was trimmed.
    oldest: ids.reduce((a, b) => Math.min(a, b), ids[0] ?? 0),
    newest: ids.reduce((a, b) => Math.max(a, b), 0),
    events: events.flatMap((event) => {
      const item = itemOf(shown, event);
      if (item === undefined && !ENDING.has(event.type)) return [];
      return [{ id: event.id, at: event.at, type: event.type, ticket: keyOf(event.ticket), pr: changeKeyOf(event.pr), item }];
    }),
  };
}

/** The item an event makes. Its detail is not in it, and its refs only when each of them parses. */
function itemOf(track: string, event: KlyroEvent): LogEvent["item"] {
  const kind = event.type === "ci-failed" ? "failed-checks" : event.type === "worker-question" && !isQuestionReminder(event) ? "question" : undefined;
  if (kind === undefined) return undefined;
  return { kind, at: event.at, track, event: event.id, ...refsOf(event), ...(event.session !== undefined && SAFE_NAME.test(event.session) ? { session: event.session } : {}) };
}

function refsOf({ ticket, pr }: KlyroEvent): { ticket?: string; pr?: string } {
  try {
    return { ...(ticket !== undefined ? { ticket: formatTicketRef(parseTicketRef(ticket)) } : {}), ...(pr !== undefined ? { pr: formatChangeRef(parseChangeRef(pr)) } : {}) };
  } catch {
    return {};
  }
}

/** The text two refs of one ticket share; undefined for none, or one that does not parse. */
export function keyOf(ticket: string | undefined): string | undefined {
  try {
    return ticket === undefined ? undefined : ticketIdentity(parseTicketRef(ticket));
  } catch {
    return undefined;
  }
}

function changeKeyOf(pr: string | undefined): string | undefined {
  try {
    return pr === undefined ? undefined : changeIdentity(parseChangeRef(pr));
  } catch {
    return undefined;
  }
}

export const isOf = (item: PushItem, track: string, event: LogEvent): boolean => "event" in item && item.event === event.id && item.at === event.at && keyOf(item.track) === track;
