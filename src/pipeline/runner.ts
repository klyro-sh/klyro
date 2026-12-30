import { join } from "node:path";
import type { Clock } from "../clock.js";
import { configSchema } from "../config.js";
import type { Inbox } from "../decisions/inbox.js";
import type { EventBus, NewEvent } from "../events/bus.js";
import { LockTimeoutError, withLock } from "../lock.js";
import type { SessionService } from "../sessions/service.js";
import { secretsDetail } from "../sessions/session-secrets.js";
import { asleepClause, liveWorkers, workerSlots } from "../sessions/slots.js";
import { createHash } from "node:crypto";
import { BriefError, parseBrief } from "../tickets/brief.js";
import { isStartable, type Ticket, whyNotStartable } from "../tickets/model.js";
import type { TicketStatus } from "../tickets/status.js";
import { Refusal } from "../refusal.js";
import { claimOrder, type CountedTrack, waitingCounts } from "../tracks/claim-order.js";
import type { TrackEntry, TrackRegistry } from "../tracks/registry.js";
import type { TrackService } from "../tracks/service.js";
import { briefFiles, type Hold, heldBy, type InFlight, type InFlightTicket, errorMessage, listFiles, type OverlapChecker, overlapMark, statusLabel } from "./overlaps.js";
import { compareTickets, formatTicketRef, parseTicketRef, sameTicket, type TicketRef, ticketIdentity, ticketRepoKey } from "../refs.js";
import { type PublishedSections, SectionGate } from "./section-gate.js";
import type { StallEntry } from "./state.js";
import { type RunnerWait, RunnerWaitsStore, sameStall } from "./waits.js";
import { safeText } from "../text.js";
import { readBudget } from "../github/budget.js";
import { budgetLow, guardLogLine, noteOnce } from "../github/budget-guard.js";

export interface RunnerDeps {
  readonly tracks: Pick<TrackService, "read" | "setStatus" | "readBrief">;
  readonly registry: Pick<TrackRegistry, "list">;
  readonly sessions: Pick<SessionService, "list" | "startWorker">;
  readonly events: Pick<EventBus, "append" | "read">;
  readonly overlaps: Pick<OverlapChecker, "inFlight">;
  /** The approved sections of the tickets published from drafts. */
  readonly sections: PublishedSections;
  /** Where the owner is asked about a changed section. */
  readonly inbox: Pick<Inbox, "post" | "viewOf" | "store">;
  /** clerk.json's watchdog entries, to name a held ticket's other ticket whose worker has stalled. */
  readonly stalls: () => Promise<readonly StallEntry[]>;
  /** Without `watchdog`, the schema's default threshold, as the watchdog uses. */
  readonly config: { readonly maxWorkingSessions: number; readonly watchdog?: { readonly thresholdMinutes: number }; readonly budgetGuardPercent: number };
  readonly stateDir: string;
  readonly clock: Clock;
  /** runner-waits.json; tests pass one that fails. */
  readonly waits?: Pick<RunnerWaitsStore, "read" | "write">;
}

/** The watchdog's default threshold, from the config schema, as the watchdog takes it. */
const defaultStallMinutes = (): number => configSchema.shape.watchdog.parse(undefined).thresholdMinutes;

/** Statuses in which a ticket still holds another: the overlap check's tickets in flight. */
const STILL_IN_FLIGHT: ReadonlySet<TicketStatus> = new Set(["working", "review", "held"]);

/** A ticket a run read on a fresh track read: whether it still holds a waiting ticket. */
interface ReadTicket {
  readonly ref: TicketRef;
  readonly status: TicketStatus;
  readonly closed: boolean;
}

export interface Peek {
  readonly candidates: Candidate[];
  readonly notes: string[];
  /** The working slots taken, without the sleeping workers. */
  readonly working: number;
  /** Sleeping workers, which take no slot, when there are any. */
  readonly asleep?: number;
  readonly unreviewed: Unreviewed[];
  readonly held: Held[];
}

/** A peek with the tickets it read, so a run can drop waits whose other ticket left flight. */
interface PeekRun extends Peek {
  readonly tickets: readonly ReadTicket[];
}

export interface Candidate {
  readonly track: TicketRef;
  readonly ticket: Ticket;
  /** From a `size: small` brief the owner last edited at scan time; `claim` reads the brief again before it starts the worker small. */
  readonly size?: "small";
}

/** A ready ticket skipped because its brief is not reviewed as it stands; its manager hears once per brief text. */
interface Unreviewed {
  readonly track: TicketRef;
  readonly ticket: TicketRef;
  readonly why: string;
  /** sha256 of the brief text as it is on GitHub; any edit gives a new one. */
  readonly textHash: string;
}

/** A ready ticket not claimed because it changes the same files as a ticket in flight, one picked earlier in the run, or a held ready ticket that goes first. */
export interface Held {
  readonly track: TicketRef;
  readonly ticket: TicketRef;
  readonly other: TicketRef;
  /** `(working, o/r#10)` for a ticket in flight; `(picked in this run)` for one picked earlier in this run, or `(ready, waiting first)` for a held ready ticket that goes first. */
  readonly otherLabel: string;
  /** Only a hold for a ticket in flight gets an event; the others last one run and are noted only. */
  readonly kind: HoldKind;
  /** Every shared file, sorted. */
  readonly files: readonly string[];
  /** The other ticket's counted PR, when there is one. */
  readonly pull?: string;
}

type BriefRead = Awaited<ReturnType<TrackService["readBrief"]>>;

/** The note on a failed overlap check; the only one without the `overlap check: ` prefix. */
function overlapFailed(error: unknown): string {
  return `overlap check failed (${errorMessage(error)}); tickets are claimed without it`;
}

/** The files a ready ticket's brief names, for the overlap check; none, with a note, when its brief is `untrusted`. */
function readyFiles(ref: TicketRef, read: BriefRead, notes: string[]): string[] {
  if (read.brief === undefined) return [];
  if (read.review === "untrusted") {
    notes.push(`overlap check: ${formatTicketRef(ref)}: its brief was last edited by someone other than the owner; its files are not compared`);
    return [];
  }
  return briefFiles(read.brief);
}

/** The reviews under which the owner was the last to edit the issue, so its `size:` line counts. */
const OWNER_EDITED: ReadonlyArray<BriefRead["review"]> = ["current", "missing", "stale"];

/**
 * `"small"` when the brief says `size: small` and the owner last edited the
 * issue; a `size: small` someone else left is dropped, with a note.
 */
function briefSize(ref: TicketRef, read: BriefRead, notes: string[]): "small" | undefined {
  if (read.brief?.size !== "small") return undefined;
  if (OWNER_EDITED.includes(read.review)) return "small";
  notes.push(`${formatTicketRef(ref)}: size: small ignored: someone other than the owner last edited the issue`);
  return undefined;
}

/** The note on a `size: small` dropped because the claim-time read of the brief failed. */
function sizeUnread(ref: TicketRef): string {
  return `${formatTicketRef(ref)}: size: small ignored: the brief could not be read again at claim time`;
}

function clause(h: Pick<Held, "otherLabel" | "files" | "other">): string {
  return `it changes the same files as ${formatTicketRef(h.other)} ${h.otherLabel}: ${listFiles(h.files)}`;
}

function acceptCommand(ticket: TicketRef, other: TicketRef): string {
  return `\`klyro overlaps accept ${formatTicketRef(ticket)} ${formatTicketRef(other)} --reason "<why>"\``;
}

/** What holds a ready ticket: one in flight, one picked earlier in the run, or a ready ticket that waits and goes first. */
export type HoldKind = "flight" | "picked" | "waiting";

function asHeld(track: TicketRef, ticket: TicketRef, hold: Hold, kind: HoldKind): Held {
  const otherLabel = kind === "picked" ? "(picked in this run)" : kind === "waiting" ? "(ready, waiting first)" : statusLabel(hold.other);
  return { track, ticket, other: parseTicketRef(hold.other.ref), otherLabel, kind, files: hold.files, ...(hold.other.pull !== undefined ? { pull: hold.other.pull } : {}) };
}

/** A track's startable tickets, in the order they are claimed, and how far a run has looked. */
interface TrackScan {
  readonly entry: TrackEntry;
  /** The track's own notes, so its lines stay together although the tracks are walked twice. */
  readonly notes: string[];
  readonly tickets: readonly Ticket[];
  next: number;
}

/** A ticket whose brief passed and that no ticket in flight holds. `overlap` says whether the overlap check ran for it, and with which accepted pairs. */
interface Examined {
  readonly ticket: Ticket;
  readonly files: readonly string[];
  readonly read: BriefRead;
  readonly overlap: { readonly checked: true; readonly accepted: InFlight["accepted"] } | { readonly checked: false };
}

/** The mark that ends a wait event: a new stall or new shared files make a new one. */
export function waitMark(ticket: TicketRef, other: TicketRef, files: readonly string[], stall: { session: string; cause: string; since: number }): string {
  const fields = [ticketIdentity(ticket), ticketIdentity(other), [...files].sort().join(","), stall.session.toLowerCase(), stall.cause, String(stall.since)];
  return `[waits ${createHash("sha256").update(fields.join("\n")).digest("hex").slice(0, 16)}]`;
}

/** A hold whose other ticket's worker has stalled, with that worker's watchdog entry. */
interface StalledHold {
  readonly held: Held;
  readonly stall: StallEntry & { readonly session: string };
  readonly mark: string;
}

/** The worker entries that name a ticket, with a session, stalled at least `thresholdMs`; any other entry is skipped. */
function stalledWorker(other: TicketRef, stalls: readonly StallEntry[], now: number, thresholdMs: number): (StallEntry & { readonly session: string }) | undefined {
  for (const e of stalls) {
    if (e.role !== "worker" || e.session === undefined || e.ticket === undefined) continue;
    let ticket: TicketRef;
    try {
      ticket = parseTicketRef(e.ticket);
    } catch {
      continue;
    }
    if (sameTicket(ticket, other) && now - e.since >= thresholdMs) return { ...e, session: e.session };
  }
  return undefined;
}

export type RunnerOutcome =
  | { readonly kind: "busy" }
  /** `notes` only when the waits check, which runs with every slot full too, failed. */
  | { readonly kind: "full"; readonly working: number; readonly limit: number; /** Sleeping workers, not counted in `working`. */ readonly asleep?: number; readonly notes?: readonly string[] }
  | { readonly kind: "nothing"; readonly notes: readonly string[] }
  | { readonly kind: "ran"; readonly claimed: readonly TicketRef[]; readonly failed: readonly string[]; readonly notes: readonly string[] }
  /** The owner's GitHub budget is below the guard's share until `reset` (epoch seconds): the run read nothing. */
  | { readonly kind: "budget"; readonly resource: string; readonly reset: number; readonly percent: number };

/**
 * The runner: claims the top startable ticket of each active track (urgent,
 * then the one more tickets wait on, then sub-issue order) and starts a worker
 * for it, while working slots are free. It calls no model; with nothing to
 * claim it exits after one GitHub read per track.
 */
export class PipelineRunner {
  constructor(private readonly deps: RunnerDeps) {}

  /**
   * What a run would claim, without changing anything. A fresh read of each
   * track; a track GitHub could not answer for right now is skipped, never
   * claimed from a cached copy.
   */
  async peek(options: { overlaps: boolean }): Promise<Peek> {
    const { candidates, notes, working, asleep, unreviewed, held } = await this.peekWith(await this.liveWorkers(), { ...options, write: false });
    return { candidates, notes, working, ...(asleep !== undefined ? { asleep } : {}), unreviewed, held };
  }

  private async liveWorkers() {
    return liveWorkers(await this.deps.sessions.list());
  }

  /** The working slots taken, as `SessionService` counts them when it starts a worker. */
  private slots(live: Awaited<ReturnType<PipelineRunner["liveWorkers"]>>) {
    return workerSlots(live, this.deps.config.maxWorkingSessions, this.deps.clock.now());
  }

  /**
   * With `overlaps`, a ticket that passed its brief check is held while it
   * changes the same files as a ticket in flight, one picked earlier in this
   * call, or a ready ticket already held in this call, for any of these
   * reasons, that goes first. One order (`claimOrder`) decides on a track,
   * between tracks, in these holds and for the free slots: urgent tickets
   * first, then the one more open tickets wait on, counted over the tracks
   * this call read fresh. On a tie, sub-issue order decides on one track, the
   * registry's order between tracks, and in a hold for a ticket on another
   * track the lower issue number. So newer tickets on the same files do not
   * keep passing a held one. Every track's first ticket not held for one in
   * flight is found before any is picked, and the tracks pick in the order of
   * those tickets. A held ticket further down another track is not looked for:
   * that would read every ready ticket's brief on every run. The tickets in
   * flight are read at most once per call.
   *
   * A published ticket whose approved section changed is skipped before its
   * brief is read, and holds no other ticket. With `write`, its manager is told,
   * the owner is asked, and an owner's edit or signed yes is recorded.
   */
  private async peekWith(live: Awaited<ReturnType<PipelineRunner["liveWorkers"]>>, options: { overlaps: boolean; write: boolean }): Promise<PeekRun> {
    const sections = new SectionGate(this.deps, options);
    /** Each track's notes, in the order of the registry. */
    const allNotes: string[][] = [];
    const read: ReadTicket[] = [];
    const unreviewed: Unreviewed[] = [];
    const held: Held[] = [];
    const picked: InFlightTicket[] = [];
    /** Ready tickets held in this call, whatever holds them: a later ticket on the same files waits behind them. */
    const waiting: InFlightTicket[] = [];
    let flight: Promise<InFlight | null> | undefined;
    const readFlight = (notes: string[]): Promise<InFlight | null> => (flight ??= this.readInFlight(notes));
    const busy = live.map((v) => parseTicketRef(v.record.ref));
    const open: Array<CountedTrack & { readonly entry: TrackEntry; readonly notes: string[] }> = [];
    for (const entry of await this.deps.registry.list()) {
      const name = formatTicketRef(entry.ref);
      const notes: string[] = [];
      allNotes.push(notes);
      if (entry.switches.paused) {
        notes.push(`${name}: paused`);
        continue;
      }
      let view;
      try {
        view = await this.deps.tracks.read(entry.ref);
      } catch (error) {
        notes.push(`${name}: could not be read (${(error as Error).message})`);
        continue;
      }
      if (!view.fresh) {
        notes.push(`${name}: GitHub is rate limited; claims nothing from a cached copy`);
        continue;
      }
      await sections.sweep(view.track, notes);
      for (const t of view.track.tickets) read.push({ ref: t.ref, status: t.status, closed: t.closed });
      if (view.track.closed) {
        notes.push(`${name}: the track issue is closed`);
        continue;
      }
      open.push({ entry, notes, track: view.track });
    }
    const order = claimOrder(waitingCounts(open));
    const scans = open.map(({ entry, notes, track }): TrackScan => ({
      entry,
      notes,
      tickets: track.tickets.filter((t) => isStartable(t) && !busy.some((b) => sameTicket(b, t.ref))).sort(order),
      next: 0,
    }));
    /** The track's next ticket whose brief passes and that no ticket in flight holds; each one held is noted and waits. */
    const step = async (scan: TrackScan): Promise<Examined | undefined> => {
      const { entry, notes } = scan;
      for (let t = scan.tickets[scan.next++]; t !== undefined; t = scan.tickets[scan.next++]) {
        const changed = await sections.problem(entry.ref, t.ref, notes);
        if (changed !== undefined) {
          notes.push(`${formatTicketRef(t.ref)}: not claimed: ${changed}`);
          continue;
        }
        // A ready label set by hand skips `klyro brief write`; a worker cannot deliver without a brief.
        const checked = await this.briefProblem(t.ref, entry.switches.requireBriefReview);
        if ("why" in checked) {
          notes.push(`${formatTicketRef(t.ref)}: not claimed: ${checked.why}`);
          if (checked.textHash !== undefined) unreviewed.push({ track: entry.ref, ticket: t.ref, why: checked.why, textHash: checked.textHash });
          continue;
        }
        const files = options.overlaps ? readyFiles(t.ref, checked.read, notes) : [];
        const inFlight = files.length > 0 ? await readFlight(notes) : null;
        if (inFlight !== null) {
          const holds = heldBy(t.ref, files, inFlight).map((h) => asHeld(entry.ref, t.ref, h, "flight"));
          if (holds.length > 0) {
            for (const h of holds) notes.push(`${formatTicketRef(t.ref)}: not claimed: ${clause(h)}`);
            held.push(...holds);
            waiting.push({ ticket: t, track: entry.ref, files: new Set(files) });
            continue;
          }
        }
        return { ticket: t, files, read: checked.read, overlap: inFlight === null ? { checked: false } : { checked: true, accepted: inFlight.accepted } };
      }
      return undefined;
    };
    const firsts: Array<{ readonly scan: TrackScan; readonly first: Examined | undefined }> = [];
    for (const scan of scans) firsts.push({ scan, first: await step(scan) });
    // The track whose offered ticket goes first picks first, so its files win over another track's; one that offers none goes last.
    const ranked = [...firsts].sort((a, b) =>
      a.first === undefined || b.first === undefined ? Number(a.first === undefined) - Number(b.first === undefined) : order(a.first.ticket, b.first.ticket),
    );
    const offers = new Map<TrackScan, Candidate>();
    for (const { scan, first } of ranked) {
      const { entry, notes } = scan;
      let ticket: Candidate["ticket"] | undefined;
      let size: Candidate["size"];
      for (let found = first; found !== undefined; found = await step(scan)) {
        const t = found.ticket;
        if (found.overlap.checked) {
          const { accepted } = found.overlap;
          // On a tie the held one goes first when it is earlier on this track, or has the lower number on another. Only tickets of
          // one repo can hold each other, and two trackers share no numbering, so no other pair is compared by number.
          const ahead = waiting.filter((w) => {
            if (ticketRepoKey(w.ticket.ref) !== ticketRepoKey(t.ref)) return false;
            const rank = order(w.ticket, t);
            if (rank !== 0) return rank < 0;
            return sameTicket(w.track, entry.ref) || (w.ticket.ref.provider === t.ref.provider && compareTickets(w.ticket.ref, t.ref) < 0);
          });
          const holds = [
            ...heldBy(t.ref, found.files, { tickets: picked, accepted }).map((h) => asHeld(entry.ref, t.ref, h, "picked")),
            ...heldBy(t.ref, found.files, { tickets: ahead, accepted }).map((h) => asHeld(entry.ref, t.ref, h, "waiting")),
          ];
          if (holds.length > 0) {
            for (const h of holds) notes.push(`${formatTicketRef(t.ref)}: not claimed: ${clause(h)}`);
            held.push(...holds);
            waiting.push({ ticket: t, track: entry.ref, files: new Set(found.files) });
            continue;
          }
        }
        if (found.files.length > 0) picked.push({ ticket: t, track: entry.ref, files: new Set(found.files) });
        ticket = t;
        size = briefSize(t.ref, found.read, notes);
        break;
      }
      if (ticket === undefined) notes.push(`${formatTicketRef(entry.ref)}: nothing startable`);
      else offers.set(scan, { track: entry.ref, ticket, ...(size !== undefined ? { size } : {}) });
    }
    // The free slots go by the tickets picked, which can differ from those the tracks were ranked by; a tie keeps the registry's order.
    const candidates = scans.flatMap((scan) => offers.get(scan) ?? []).sort((a, b) => order(a.ticket, b.ticket));
    const slots = this.slots(live);
    return { candidates, notes: allNotes.flat(), working: slots.taken, ...(slots.asleep > 0 ? { asleep: slots.asleep } : {}), unreviewed, held, tickets: read };
  }

  /**
   * One run: at most one claim per track, and never past
   * `maxWorkingSessions`. Only one runner runs at a time; a second exits.
   */
  async run(): Promise<RunnerOutcome> {
    try {
      return await withLock(join(this.deps.stateDir, "runner.lock"), { clock: this.deps.clock, waitMs: 0 }, () =>
        this.runLocked(),
      );
    } catch (error) {
      if (error instanceof LockTimeoutError) return { kind: "busy" };
      throw error;
    }
  }

  /**
   * Claims one named ticket now and starts its worker (`klyro runner
   * --ticket`, and the web page's Start worker on a ready ticket), with every
   * check a run makes: a free working slot, a fresh read of its track, the
   * track not paused or closed, the ticket startable, its approved section as
   * the owner approved it and its brief as the track's switches want it, then the ready-to-working claim and its
   * `claimed` event. Each refusal says why.
   */
  async claimTicket(ref: TicketRef): Promise<{ track: TicketRef; ticket: TicketRef; session: string; notes: string[] }> {
    try {
      return await withLock(join(this.deps.stateDir, "runner.lock"), { clock: this.deps.clock, waitMs: 0 }, () => this.claimTicketLocked(ref));
    } catch (error) {
      if (error instanceof LockTimeoutError) throw new Refusal("another runner is running; try again in a moment");
      throw error;
    }
  }

  private async claimTicketLocked(ref: TicketRef): Promise<{ track: TicketRef; ticket: TicketRef; session: string; notes: string[] }> {
    const name = formatTicketRef(ref);
    const live = await this.liveWorkers();
    if (live.some((v) => sameTicket(parseTicketRef(v.record.ref), ref))) throw new Refusal(`${name} already has a running worker`);
    const limit = this.deps.config.maxWorkingSessions;
    const { taken, asleep } = this.slots(live);
    if (taken >= limit) throw new Refusal(`${taken} workers are running, the limit (${limit})${asleepClause(asleep)}; stop one or raise the limit`);
    // Another track that cannot be read does not keep this ticket from starting.
    const unread: string[] = [];
    for (const entry of await this.deps.registry.list()) {
      let view;
      try {
        view = await this.deps.tracks.read(entry.ref);
      } catch (error) {
        unread.push(`${formatTicketRef(entry.ref)} could not be read (${(error as Error).message})`);
        continue;
      }
      const ticket = view.track.tickets.find((t) => sameTicket(t.ref, ref));
      if (ticket === undefined) continue;
      const track = formatTicketRef(entry.ref);
      if (entry.switches.paused) throw new Refusal(`${track} is paused; resume it first`);
      if (!view.fresh) throw new Refusal(`GitHub is rate limited; ${name} is not claimed from a cached copy`);
      if (view.track.closed) throw new Refusal(`the track ${track} is closed`);
      const why = whyNotStartable(ticket);
      if (why !== undefined) throw new Refusal(`${name} cannot start: ${why}`);
      const notes: string[] = [];
      const changed = await new SectionGate(this.deps, { write: true }).problem(entry.ref, ticket.ref, notes);
      if (changed !== undefined) throw new Refusal(`${name} is not claimed: ${changed}`);
      const checked = await this.briefProblem(ticket.ref, entry.switches.requireBriefReview);
      if ("why" in checked) throw new Refusal(`${name} is not claimed: ${checked.why}`);
      const files = readyFiles(ticket.ref, checked.read, notes);
      if (files.length > 0) {
        const inFlight = await this.readInFlight(notes);
        if (inFlight !== null) {
          const holds = heldBy(ticket.ref, files, inFlight).map((h) => asHeld(entry.ref, ticket.ref, h, "flight"));
          if (holds.length > 0) {
            throw new Refusal(
              `${name} is not claimed: ${holds.map(clause).join("; ")}. If they can run together: ${holds.map((h) => acceptCommand(ticket.ref, h.other)).join(" and ")}`,
            );
          }
        }
      }
      const size = briefSize(ticket.ref, checked.read, notes);
      const result = await this.claim({ track: entry.ref, ticket, ...(size !== undefined ? { size } : {}) }, notes);
      if ("failed" in result) throw new Refusal(`${name}: ${result.failed}`);
      return { track: entry.ref, ticket: ticket.ref, session: result.session, notes };
    }
    if (unread.length > 0) throw new Refusal(`${name} was not found: ${unread.join("; ")}`);
    throw new Refusal(`${name} is not a ticket of any track here`);
  }

  /**
   * The tickets in flight, with each of the check's notes added to `notes`
   * under the `overlap check: ` prefix; null, with the failure note, when the
   * check throws, so nothing is held.
   */
  private async readInFlight(notes: string[]): Promise<InFlight | null> {
    try {
      const flight = await this.deps.overlaps.inFlight();
      notes.push(...flight.notes.map((n) => `overlap check: ${n}`));
      return flight;
    } catch (error) {
      notes.push(overlapFailed(error));
      return null;
    }
  }

  private async runLocked(): Promise<RunnerOutcome> {
    // The budget guard: below its share, a run reads nothing until the reset. The owner's own start and --peek are not guarded.
    // At 0 the guard is off and reads no budget record.
    const now = this.deps.clock.now();
    const percent = this.deps.config.budgetGuardPercent;
    const low = percent === 0 ? undefined : budgetLow(await readBudget(this.deps.stateDir, now), now, percent);
    if (low !== undefined) {
      noteOnce(this.deps.stateDir, "runner", low.resource, low.reset, guardLogLine(now, "runner", low, percent, "the runner reads nothing"));
      return { kind: "budget", resource: low.resource, reset: low.reset, percent };
    }
    const limit = this.deps.config.maxWorkingSessions;
    const live = await this.liveWorkers();
    const { taken, asleep } = this.slots(live);
    const overlaps = taken < limit;
    const { candidates, notes, unreviewed, held, tickets } = await this.peekWith(live, { overlaps, write: true });
    await this.tellUnreviewed(unreviewed);
    const holds = held.filter((h) => h.kind === "flight");
    await this.tellOverlaps(holds);
    const waitNotes = await this.checkWaits(holds, overlaps, tickets);
    notes.push(...waitNotes);
    if (taken >= limit) return { kind: "full", working: taken, limit, ...(asleep > 0 ? { asleep } : {}), ...(waitNotes.length > 0 ? { notes: waitNotes } : {}) };
    if (candidates.length === 0) return { kind: "nothing", notes };
    const claimed: TicketRef[] = [];
    const failed: string[] = [];
    for (const candidate of candidates.slice(0, limit - taken)) {
      // A sleeping worker that woke takes its slot again: stop before a claim that starting the worker would refuse.
      if (this.slots(await this.liveWorkers()).taken >= limit) {
        notes.push("the working slots filled up during this run; the next run claims the rest");
        break;
      }
      const result = await this.claim(candidate, notes);
      if ("session" in result) claimed.push(candidate.ticket.ref);
      else failed.push(`${formatTicketRef(candidate.ticket.ref)}: ${result.failed}`);
    }
    return { kind: "ran", claimed, failed, notes };
  }

  /**
   * Why a ticket's brief keeps it from being claimed, or undefined when it may
   * be. With `requireReview` (the track's `requireBriefReview` switch) the
   * brief must be reviewed as it stands: its marker matches it, and the owner
   * last edited the issue. A reviewed brief is not judged again here, so a
   * later tightening of the write checks never stalls reviewed tickets. Such a
   * skip has `textHash`, so its manager hears. A brief that passes comes
   * back as read, so the overlap check reads it no second time.
   */
  private async briefProblem(ref: TicketRef, requireReview: boolean): Promise<{ why: string; textHash?: string } | { read: BriefRead }> {
    let brief;
    try {
      brief = await this.deps.tracks.readBrief(ref);
    } catch (error) {
      return { why: `its brief could not be read (${(error as Error).message})` };
    }
    if (brief.brief === undefined) return { why: brief.problem ?? "it has no brief" };
    if (!requireReview || brief.review === "current") return { read: brief };
    const textHash = createHash("sha256").update(brief.text ?? "").digest("hex");
    if (brief.review === "stale") return { why: "brief not reviewed: it changed after its review", textHash };
    if (brief.review === "untrusted") return { why: "brief not reviewed: someone other than the owner last edited the issue", textHash };
    try {
      parseBrief(brief.text ?? "", "write");
    } catch (error) {
      if (!(error instanceof BriefError)) throw error;
      const more = error.problems.length > 1 ? ` (and ${error.problems.length - 1} more)` : "";
      return { why: `brief not reviewed, and it does not pass the write checks: ${error.problems[0] ?? ""}${more}`, textHash };
    }
    return { why: "brief not reviewed", textHash };
  }

  /**
   * Tells each manager about its skipped unreviewed briefs once per ticket
   * and brief text. The event log is the memory, read once per track: a run
   * that finds an event already there writes nothing, and an edit to the
   * brief gives a new key.
   */
  private async tellUnreviewed(skipped: readonly Unreviewed[]): Promise<void> {
    const byTrack = new Map<string, Unreviewed[]>();
    for (const s of skipped) byTrack.set(formatTicketRef(s.track), [...(byTrack.get(formatTicketRef(s.track)) ?? []), s]);
    for (const group of byTrack.values()) {
      const track = group[0]?.track;
      if (track === undefined) continue;
      let past: Awaited<ReturnType<RunnerDeps["events"]["read"]>> = [];
      try {
        past = await this.deps.events.read(track);
      } catch {
        // An unreadable log: tell() reports the write failure, if any.
      }
      for (const { ticket, why, textHash } of group) {
        const ref = formatTicketRef(ticket);
        const mark = `[brief ${textHash.slice(0, 16)}]`;
        if (past.some((e) => e.type === "brief-not-reviewed" && e.ticket === ref && e.detail.endsWith(mark))) continue;
        await this.tell(track, {
          type: "brief-not-reviewed",
          ticket: ref,
          detail: `${ref} is ready but not claimed: ${why}. Check and review the brief (the klyro:brief skill), then \`klyro brief write ${ref} --file <file> --reviewed <record> --note "<why>"\`. ${mark}`,
        });
      }
    }
  }

  /**
   * Tells each manager about its held tickets once per pair, for as long as
   * its event log keeps the event: the mark depends only on the pair, so new
   * shared files or a new status of the other ticket send nothing new.
   */
  private async tellOverlaps(held: readonly Held[]): Promise<void> {
    const byTrack = new Map<string, Held[]>();
    for (const h of held) byTrack.set(formatTicketRef(h.track), [...(byTrack.get(formatTicketRef(h.track)) ?? []), h]);
    for (const group of byTrack.values()) {
      const track = group[0]?.track;
      if (track === undefined) continue;
      let past: Awaited<ReturnType<RunnerDeps["events"]["read"]>> = [];
      try {
        past = await this.deps.events.read(track);
      } catch {
        // An unreadable log: tell() reports the write failure, if any.
      }
      const told = new Set<string>();
      for (const h of group) {
        const mark = overlapMark(h.ticket, h.other);
        if (told.has(mark) || past.some((e) => e.type === "overlap" && e.detail.endsWith(mark))) continue;
        told.add(mark);
        const ref = formatTicketRef(h.ticket);
        const other = formatTicketRef(h.other);
        await this.tell(track, {
          type: "overlap",
          ticket: ref,
          detail: `${ref} is ready but not claimed: ${clause(h)}. It is claimed once ${other} merges. To make the order explicit add a "blocked by" dependency; if they can run together, ${acceptCommand(h.ticket, h.other)}. ${mark}`,
        });
      }
    }
  }

  /**
   * Names each hold whose other ticket's worker has stalled: one `overlap`
   * event per wait mark to the waiting ticket's track, and runner-waits.json
   * for the Now page. With the overlap check off (all slots full) there are
   * no holds, so the file keeps the waits whose stall and other ticket still
   * stand. Nothing here keeps a ticket from being claimed.
   */
  private async checkWaits(holds: readonly Held[], overlaps: boolean, tickets: readonly ReadTicket[]): Promise<string[]> {
    let stalls: readonly StallEntry[];
    try {
      stalls = await this.deps.stalls();
    } catch (error) {
      return [`waits check: the stalled workers could not be read (${errorMessage(error)})`];
    }
    const store = this.deps.waits ?? new RunnerWaitsStore({ stateDir: this.deps.stateDir });
    const now = this.deps.clock.now();
    let waits: RunnerWait[];
    if (overlaps) {
      const thresholdMs = (this.deps.config.watchdog?.thresholdMinutes ?? defaultStallMinutes()) * 60_000;
      const stalled: StalledHold[] = [];
      for (const h of holds) {
        const stall = stalledWorker(h.other, stalls, now, thresholdMs);
        if (stall === undefined) continue;
        const mark = waitMark(h.ticket, h.other, h.files, stall);
        if (stalled.some((s) => s.mark === mark)) continue;
        stalled.push({ held: h, stall, mark });
      }
      await this.tellWaits(stalled, now);
      waits = stalled.map(({ held: h, stall }) => ({
        track: formatTicketRef(h.track),
        ticket: formatTicketRef(h.ticket),
        other: formatTicketRef(h.other),
        ...(h.pull !== undefined ? { pull: h.pull } : {}),
        session: stall.session,
        cause: stall.cause,
        since: stall.since,
      }));
    } else {
      // A ticket on a track this run did not read keeps its wait.
      const seen = (text: string) => {
        const ref = parseTicketRef(text);
        return tickets.find((t) => sameTicket(t.ref, ref));
      };
      const over = (w: RunnerWait): boolean => {
        if (!stalls.some((e) => sameStall(w, e))) return true;
        const other = seen(w.other);
        if (other !== undefined && (other.closed || !STILL_IN_FLIGHT.has(other.status))) return true;
        // The waiting ticket itself no longer waits once it is closed or leaves ready.
        const waiting = seen(w.ticket);
        return waiting !== undefined && (waiting.closed || waiting.status !== "ready");
      };
      waits = (await store.read()).filter((w) => !over(w));
    }
    try {
      await store.write(now, waits);
    } catch (error) {
      return [`waits check: runner-waits.json could not be written (${errorMessage(error)})`];
    }
    return [];
  }

  /** One `overlap` event per wait mark, unless the track's event log already has it. */
  private async tellWaits(stalled: readonly StalledHold[], now: number): Promise<void> {
    const past = new Map<string, Awaited<ReturnType<RunnerDeps["events"]["read"]>>>();
    for (const { held: h, stall, mark } of stalled) {
      const key = formatTicketRef(h.track);
      let log = past.get(key);
      if (log === undefined) {
        try {
          log = await this.deps.events.read(h.track);
        } catch {
          // An unreadable log: tell() reports the write failure, if any.
          log = [];
        }
        past.set(key, log);
      }
      if (log.some((e) => e.type === "overlap" && e.detail.endsWith(mark))) continue;
      const ref = formatTicketRef(h.ticket);
      const other = formatTicketRef(h.other);
      const session = safeText(stall.session);
      const minutes = Math.floor((now - stall.since) / 60_000);
      const pull = h.pull !== undefined ? ` (PR ${h.pull})` : "";
      await this.tell(h.track, {
        type: "overlap",
        ticket: ref,
        detail: `${ref} waits on ${other}${pull}, whose worker ${session} has stalled ${minutes} min (${stall.cause}). It changes the same files: ${listFiles(h.files)}. Peek at ${session} and get it going; if the two can run together, ${acceptCommand(h.ticket, h.other)}. ${mark}`,
      });
    }
  }

  /**
   * Claims one ticket and starts its worker: the session's name, or why it
   * failed. A `size: small` from the scan counts only if a read of the brief
   * just before the start still says so with the owner as its last editor;
   * otherwise the worker starts on the worker's settings, with a note.
   */
  private async claim({ track, ticket, size }: Candidate, notes: string[]): Promise<{ session: string } | { failed: string }> {
    const ref = formatTicketRef(ticket.ref);
    try {
      // Re-read just before the write: refused unless it is still ready.
      await this.deps.tracks.setStatus(ticket.ref, "working", { from: ["ready"] });
    } catch (error) {
      // Someone else moved it first: nothing to undo and nothing to report.
      return { failed: `not claimed: ${(error as Error).message}` };
    }
    const startSize = size === undefined ? undefined : await this.sizeAtClaim(ticket.ref, notes);
    let session;
    try {
      session = await this.deps.sessions.startWorker(ticket.ref, { track: track, ...(startSize !== undefined ? { size: startSize } : {}) });
    } catch (error) {
      const why = (error as Error).message;
      // Only a worker that did not start gives the ticket back, so the next run can try again.
      const back = await this.deps.tracks.setStatus(ticket.ref, "ready", { from: ["working"] }).then(
        () => "it is ready again",
        (e: unknown) => `it could not be set back to ready (${(e as Error).message}); fix its label`,
      );
      await this.tell(track, { type: "claim-failed", ticket: ref, detail: `the worker for ${ref} did not start: ${why}; ${back}` });
      return { failed: `worker did not start: ${why}` };
    }
    await this.tell(track, { type: "claimed", ticket: ref, detail: `worker ${session.record.name} started on ${ref}${secretsDetail(session.notes)}` });
    return { session: session.record.name };
  }

  /** The size a claimed ticket starts with, from a fresh read of its brief: someone may have edited the issue since the scan. */
  private async sizeAtClaim(ref: TicketRef, notes: string[]): Promise<"small" | undefined> {
    let read: BriefRead;
    try {
      read = await this.deps.tracks.readBrief(ref);
    } catch {
      notes.push(sizeUnread(ref));
      return undefined;
    }
    if (read.brief === undefined) {
      const why = read.problem === undefined ? "the issue no longer has a brief" : `the brief no longer parses (${read.problem})`;
      notes.push(`${formatTicketRef(ref)}: size: small ignored: at claim time ${why}`);
      return undefined;
    }
    if (read.brief.size !== "small") {
      notes.push(`${formatTicketRef(ref)}: size: small ignored: the brief no longer says size: small at claim time`);
      return undefined;
    }
    return briefSize(ref, read, notes);
  }

  /** An event that cannot be written is reported, never allowed to undo a claim. */
  private async tell(track: TicketRef, event: NewEvent): Promise<void> {
    try {
      await this.deps.events.append(track, [event]);
    } catch (error) {
      process.stderr.write(`klyro runner: could not write a ${event.type} event: ${(error as Error).message}\n`);
    }
  }
}
