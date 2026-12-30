import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { formatChangeRef, formatTicketRef, parseChangeRef, parseTicketRef, type TicketRef } from "../refs.js";
import type { Ticket } from "../tickets/model.js";
import { waitingCounts } from "../tracks/claim-order.js";
import type { TrackEntry } from "../tracks/registry.js";
import type { FreshTrack } from "./blocker-events.js";
import { SIGNAL_KINDS, type SignalKind } from "./signal-kinds.js";
import type { ClerkState } from "./state.js";

/*
 * Signals: what slows work down across all tracks (SPEC.md "Signals"), in
 * signals.json. Plain code over what a clerk run read anyway: it calls no
 * model and no GitHub, and tells nobody. Only the clerk writes the file, under
 * clerk.lock; System > Health reads it.
 */

interface Rule {
  /** The count that raises the signal. */
  readonly threshold: number;
  /** How far the count grows past the last `level` before the signal got worse. */
  readonly step: number;
  /** How long the count must have been at the threshold before the signal is raised. */
  readonly afterMs: number;
}

/** When each kind is raised, and when it got worse. */
export const SIGNAL_RULES: Readonly<Record<SignalKind, Rule>> = {
  "conflicted-often": { threshold: 3, step: 2, afterMs: 0 },
  "holds-up-many": { threshold: 3, step: 3, afterMs: 24 * 60 * 60_000 },
  "many-review-rounds": { threshold: 5, step: 3, afterMs: 0 },
};

type PullKind = Exclude<SignalKind, "holds-up-many">;

/** What each kind about a pull request counts, from the keys of the events the clerk sent. */
const PULL_COUNTS: Readonly<Record<PullKind, (sent: ClerkState["sent"], pr: string) => number>> = {
  "conflicted-often": conflictedHeads,
  "many-review-rounds": reviewRounds,
};
const PULL_KINDS = Object.keys(PULL_COUNTS) as PullKind[];

/** Whether `text` is a ref in the short form Klyro writes, not a link that also parses. */
function isRef(canonical: (text: string) => string): (text: string) => boolean {
  return (text) => {
    try {
      return canonical(text) === text;
    } catch {
      return false;
    }
  };
}

const ticketText = z.string().refine(
  isRef((text) => formatTicketRef(parseTicketRef(text))),
  "not a ticket ref",
);
const changeText = z.string().refine(
  isRef((text) => formatChangeRef(parseChangeRef(text))),
  "not a change ref",
);
/** Epoch milliseconds that a Date can hold. */
const time = z.number().int().min(0).max(8.64e15);
const count = z.number().int().min(1);

const signalFields = z.strictObject({
  kind: z.enum(SIGNAL_KINDS),
  ticket: ticketText,
  /** The registered track the ticket is on. */
  track: ticketText.optional(),
  pr: changeText.optional(),
  count,
  /** The count that raised it or last made it worse. */
  level: count.optional(),
  /** When a run first saw the count at the threshold. */
  since: time,
  /** Absent while the count has not stood long enough. */
  raisedAt: time.optional(),
  worseAt: time.optional(),
});
type SignalFields = z.infer<typeof signalFields>;

/** A kind about a pull request names it and its track, and is raised at once; `holds-up-many` names none. */
function hasFieldsOfItsKind({ kind, pr, track, raisedAt }: SignalFields): boolean {
  if (kind === "holds-up-many") return pr === undefined;
  return pr !== undefined && track !== undefined && raisedAt !== undefined;
}

/** `level` and `raisedAt` are set together. */
function hasLevelOnceRaised({ level, raisedAt }: SignalFields): boolean {
  return (level === undefined) === (raisedAt === undefined);
}

/** Only a raised signal gets worse. */
function isWorseOnlyOnceRaised({ worseAt, raisedAt }: SignalFields): boolean {
  return worseAt === undefined || raisedAt !== undefined;
}

const signalSchema = signalFields
  .refine(hasFieldsOfItsKind, "fields of another kind")
  .refine(hasLevelOnceRaised, "level and raisedAt are not set together")
  .refine(isWorseOnlyOnceRaised, "worse before it was raised");

/** The file as a whole; each signal is checked on its own, so one bad record drops only itself. */
const fileSchema = z.strictObject({ version: z.literal(1), signals: z.array(z.unknown()) });

export type Signal = z.infer<typeof signalSchema>;

/** A signal that shows: `holds-up-many` is on record a day before it is raised. */
export type RaisedSignal = Signal & { readonly raisedAt: number };

export function isRaised(signal: Signal): signal is RaisedSignal {
  return signal.raisedAt !== undefined;
}

/** What a clerk run knows when it looks for signals. */
export interface SignalFacts {
  readonly now: number;
  readonly sent: ClerkState["sent"];
  /** The clerk's tickets, for the open PR of each. */
  readonly tickets: ClerkState["tickets"];
  /** Every registered track, also one this run could not read. */
  readonly registered: ReadonlyArray<Pick<TrackEntry, "ref" | "switches">>;
  /** The registered tracks this run read fresh, paused ones included. */
  readonly fresh: readonly FreshTrack[];
  /** The tickets, lowercased, this run skipped under the budget guard or failed to follow. */
  readonly skipped: ReadonlySet<string>;
}

/** A ticket as this run read it, on its track. */
interface Placed extends FreshTrack {
  readonly ticket: Ticket;
}

/** The signals after a run: raised, kept, grown worse or gone. */
export function nextSignals(before: readonly Signal[], facts: SignalFacts): Signal[] {
  const placed = new Map<string, Placed>();
  for (const { entry, track } of facts.fresh) {
    for (const ticket of track.tickets) placed.set(keyOf(ticket.ref), { entry, track, ticket });
  }
  const ofPulls = before.filter((s) => s.kind !== "holds-up-many");
  const ofBlockers = before.filter((s) => s.kind === "holds-up-many");
  return [...pullSignals(ofPulls, facts, placed), ...blockerSignals(ofBlockers, facts, placed)];
}

function keyOf(ref: TicketRef): string {
  return formatTicketRef(ref).toLowerCase();
}

/** Whether a ticket has an open PR this run could follow, on a track that is worked on. */
function isFollowed(key: string, { entry, track, ticket }: Placed, facts: SignalFacts): boolean {
  if (entry.switches.paused || track.closed) return false;
  if (ticket.closed || facts.tickets[key]?.closed === true) return false;
  return !facts.skipped.has(key);
}

function pullSignals(before: readonly Signal[], facts: SignalFacts, placed: ReadonlyMap<string, Placed>): Signal[] {
  const known = new Map(before.map((s) => [identity(s), s]));
  const found = new Map<string, Signal>();
  for (const [key, at] of placed) {
    const pr = facts.tickets[key]?.pull?.pr;
    if (pr === undefined || !isFollowed(key, at, facts)) continue;
    for (const kind of PULL_KINDS) {
      const about = { kind, ticket: formatTicketRef(at.ticket.ref), track: formatTicketRef(at.entry.ref), pr };
      const signal = counted(known.get(identity(about)), about, PULL_COUNTS[kind](facts.sent, pr), facts.now);
      if (signal !== undefined) found.set(identity(about), signal);
    }
  }
  const active = new Set(facts.registered.filter((e) => !e.switches.paused).map((e) => keyOf(e.ref)));
  const read = new Set(facts.fresh.map((f) => keyOf(f.entry.ref)));
  // What this run did not read stays as it is, unless the registry alone ends it.
  const unread = ({ ticket, track = "" }: Signal) => {
    const key = ticket.toLowerCase();
    const at = placed.get(key);
    const name = at === undefined ? track.toLowerCase() : keyOf(at.entry.ref);
    return active.has(name) && (!read.has(name) || facts.skipped.has(key));
  };
  return [...before.filter((s) => !found.has(identity(s)) && unread(s)), ...found.values()];
}

function blockerSignals(before: readonly Signal[], facts: SignalFacts, placed: ReadonlyMap<string, Placed>): Signal[] {
  const isClosed = (key: string) => {
    const at = placed.get(key);
    return at !== undefined && (at.ticket.closed || facts.tickets[key]?.closed === true);
  };
  // A track that was not read may hold waiting tickets, so no count is right.
  if (facts.fresh.length < facts.registered.length) return before.filter((s) => !isClosed(s.ticket.toLowerCase()));
  const known = new Map(before.map((s) => [identity(s), s]));
  const blockers = new Map<string, string>();
  for (const { ref } of facts.fresh.flatMap((f) => f.track.tickets).flatMap((t) => t.blockedBy)) {
    blockers.set(keyOf(ref), formatTicketRef(ref));
  }
  const signals: Signal[] = [];
  for (const [key, waiting] of waitingCounts(facts.fresh)) {
    const ticket = blockers.get(key);
    if (ticket === undefined || isClosed(key)) continue;
    const at = placed.get(key);
    const about = { kind: "holds-up-many" as const, ticket, ...(at !== undefined ? { track: formatTicketRef(at.entry.ref) } : {}) };
    const signal = counted(known.get(identity(about)), about, waiting, facts.now);
    if (signal !== undefined) signals.push(signal);
  }
  return signals;
}

/** A signal is one per kind and ticket, and per pull request for the kinds about one. */
export function identity({ kind, ticket, pr = "" }: Pick<Signal, "kind" | "ticket" | "pr">): string {
  return JSON.stringify([kind, ticket.toLowerCase(), pr.toLowerCase()]);
}

/** The signal with this run's count; undefined below the threshold. */
function counted(before: Signal | undefined, about: Pick<Signal, "kind" | "ticket" | "track" | "pr">, count: number, now: number): Signal | undefined {
  const { threshold, step, afterMs } = SIGNAL_RULES[about.kind];
  if (count < threshold) return undefined;
  const since = before?.since ?? now;
  if (before?.level === undefined) return { ...about, count, since, ...(now - since >= afterMs ? { level: count, raisedAt: now } : {}) };
  const { level, raisedAt, worseAt } = before;
  if (count >= level + step) return { ...about, count, level: count, since, raisedAt, worseAt: now };
  return { ...about, count, level, since, raisedAt, ...(worseAt !== undefined ? { worseAt } : {}) };
}

/** What follows `prefix` in the keys that start with it. */
function keysAfter(sent: ClerkState["sent"], prefix: string): string[] {
  return Object.keys(sent)
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
}

/** The heads of the PR that had a merge conflict: the keys `conflicts:<pr>:<sha>`. */
function conflictedHeads(sent: ClerkState["sent"], pr: string): number {
  return new Set(keysAfter(sent, `conflicts:${pr.toLowerCase()}:`)).size;
}

/** The reviews that asked for changes on the PR: the keys `changes-requested:<pr>:<sha>:<review>`, where one review has a key on each head it stood on. */
function reviewRounds(sent: ClerkState["sent"], pr: string): number {
  const reviews = new Set<string>();
  for (const rest of keysAfter(sent, `changes-requested:${pr.toLowerCase()}:`)) {
    const [head, review = "-"] = rest.split(":");
    // `activity:<time>` tells of review threads, and `-` of a review the clerk does not know.
    if (head !== "activity" && review !== "-") reviews.add(review);
  }
  return reviews.size;
}

/** The signal in one sentence for the owner. */
export function signalText({ kind, ticket, pr = "", count }: Signal): string {
  if (kind === "conflicted-often") return `${pr} had merge conflicts on ${count} different commits`;
  if (kind === "holds-up-many") return `${count} open tickets wait on ${ticket}`;
  return `Reviewers asked for changes ${count} times on ${pr}`;
}

/** The raised signals, the one that was raised or got worse last first. */
export function newestSignals(signals: readonly Signal[]): RaisedSignal[] {
  const changed = (s: RaisedSignal) => s.worseAt ?? s.raisedAt;
  return signals.filter(isRaised).sort((a, b) => changed(b) - changed(a));
}

export function signalsFile(stateDir: string): string {
  return join(stateDir, "signals.json");
}

/** What signals.json holds; `unread` when it is there and cannot be used as a whole. */
export interface SignalsRead {
  readonly signals: readonly Signal[];
  readonly unread: boolean;
}

export class SignalStore {
  constructor(private readonly deps: { readonly stateDir: string }) {}

  async read(): Promise<SignalsRead> {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(signalsFile(this.deps.stateDir), "utf8"));
    } catch (error) {
      return { signals: [], unread: !isNotFound(error) };
    }
    const file = fileSchema.safeParse(raw);
    if (!file.success) return { signals: [], unread: true };
    const signals = file.data.signals.flatMap((record) => {
      const signal = signalSchema.safeParse(record);
      return signal.success ? [signal.data] : [];
    });
    return { signals, unread: false };
  }

  async write(signals: readonly Signal[]): Promise<void> {
    await writeFileAtomic(signalsFile(this.deps.stateDir), `${JSON.stringify({ version: 1, signals }, null, 2)}\n`);
  }
}
