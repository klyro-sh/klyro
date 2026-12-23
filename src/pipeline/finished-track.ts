import { createHash } from "node:crypto";
import { GATE_NAMES, gateLooser } from "../config.js";
import type { Inbox } from "../decisions/inbox.js";
import { type Decision, isClerkCloseQuestion } from "../decisions/model.js";
import type { SessionService, SessionView } from "../sessions/service.js";
import type { Track } from "../tickets/model.js";
import { formatTicketRef, parseTicketRef, sameTicket, type TicketRef, ticketIdentity, ticketShortId } from "../refs.js";
import type { TrackEntry } from "../tracks/registry.js";
import type { PullHost } from "./clerk.js";
import { errorReason } from "./errors.js";

// The clerk's question whether to close a track whose tickets are all closed,
// and what it does with the answer (SPEC "Pipeline", "Finished track").

export interface FinishedTracksDeps {
  readonly inbox: Pick<Inbox, "post" | "viewOf" | "store">;
  readonly pulls: Pick<PullHost, "closeIssue">;
  readonly sessions: Pick<SessionService, "stop">;
  /** Takes the track off this machine's list, its track label included (`TrackService.remove`). */
  readonly removeTrack: (ref: TicketRef) => Promise<unknown>;
  readonly dryRun?: boolean;
}

/** What one clerk run read of a track. */
export interface FinishedTrackRun {
  readonly entry: TrackEntry;
  readonly track: Track;
  /** Reads the track from its tracker again, right before it is closed. */
  reread(): Promise<{ readonly track: Track; readonly fresh: boolean }>;
  /** Why the track is not at rest though its tickets are closed, such as a worker that still runs; undefined when it is. */
  readonly busy: string | undefined;
  /** The sessions as this run listed them, but for those it stopped. */
  readonly sessions: readonly SessionView[];
  act(line: string): void;
  note(line: string): void;
}

/** Withdrawn for one of these, a question may be asked again; withdrawn for anything else, the owner took it back, which counts as "keep". */
const TICKETS_CHANGED = "the track's tickets changed since it was asked";
const GATE_CHANGED = "the track got a setting of its own since it was asked";
const TRACK_GONE = "the track is no longer on this machine's list";
const ASK_AGAIN: ReadonlySet<string> = new Set([TICKETS_CHANGED, GATE_CHANGED, TRACK_GONE]);

const REOPEN = "it stays a track here, but its issue is closed; reopen the issue and check its manager runs to go on with it";

/** Whether a track has tickets and Klyro read every one of them as closed. */
export function allTicketsClosed(track: Pick<Track, "tickets" | "ticketsTruncated">): boolean {
  return !track.ticketsTruncated && track.tickets.length > 0 && track.tickets.every((t) => t.closed);
}

/**
 * The base id of the question to close a track. It names the track's exact set
 * of tickets and when the track was added here, so a track kept open is asked
 * about again only once its tickets are others, and one added again is new.
 */
export function closeQuestionId(track: Pick<Track, "ref" | "tickets">, addedAt: string): string {
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const tickets = track.tickets.map((t) => ticketIdentity(t.ref)).sort().join("\n");
  return `close-track-${ticketShortId(track.ref)}-${hash(ticketIdentity(track.ref)).slice(0, 10)}-${hash(`${addedAt}\n${tickets}`).slice(0, 12)}`;
}

/** One clerk run's finished tracks. */
export class FinishedTracks {
  private decisions: Promise<Decision[]> | undefined;

  constructor(private readonly deps: FinishedTracksDeps) {}

  /**
   * Asks the owner whether to close a finished track, or acts on the answer.
   * Returns whether the track was closed here, with the sessions it stopped.
   */
  async follow(run: FinishedTrackRun): Promise<{ readonly closed: boolean; readonly stopped: readonly string[] }> {
    const NOTHING = { closed: false, stopped: [] };
    const name = formatTicketRef(run.track.ref);
    const all = await this.listed();
    const here = all.filter((d) => sameTicket(parseTicketRef(d.posted.track), run.track.ref));
    const questions = here.filter(isClerkCloseQuestion);
    const idOf = (track: Track) => (allTicketsClosed(track) ? closeQuestionId(track, run.entry.addedAt) : undefined);
    const id = idOf(run.track);
    for (const d of questions) {
      if (id !== undefined && isUnder(d.posted.id, id)) continue;
      // A failed close may have closed the issue already.
      if (run.track.closed && d.status === "answered" && d.acted === undefined && d.answer?.chosen === "close") run.note(`${name}: ${REOPEN}`);
      await this.withdraw(d, TICKETS_CHANGED, run);
    }
    if (id === undefined) return NOTHING;

    const gates = ownStricterGates(run.entry);
    // Its answer may bring new tickets, so the track is not finished before it is given.
    const waiting = here.find((d) => d.status === "open" && !isClerkCloseQuestion(d));
    const busy = run.busy ?? (waiting !== undefined ? `${waiting.posted.id} waits for your answer` : undefined);
    const latest = questions.filter((d) => isUnder(d.posted.id, id)).sort((a, b) => askNumber(b, id) - askNumber(a, id))[0];
    const again = latest?.status === "withdrawn" && ASK_AGAIN.has(latest.withdrawn?.reason ?? "");
    if (latest !== undefined && !again) {
      if (latest.status === "withdrawn") return NOTHING;
      const chosen = latest.status === "answered" ? latest.answer?.chosen : undefined;
      if (chosen !== undefined && chosen !== "close" && latest.acted !== undefined) return NOTHING;
      // It was asked without naming every setting that closing drops now.
      if (chosen !== "keep" && gates.length > 0 && !latest.posted.evidence.some((e) => e.fact === gatesFact(gates))) {
        await this.withdraw(latest, GATE_CHANGED, run);
        return NOTHING;
      }
      if (chosen === undefined) return NOTHING;
      if (!(await this.deps.inbox.viewOf(latest)).settled) {
        run.note(`${name}: the answer to ${latest.posted.id} is not signed; answer it again on the inbox page`);
        return NOTHING;
      }
      if (chosen !== "close") {
        run.act(`keep ${name}: you answered ${latest.posted.id} with "${chosen}"`);
        if (run.track.closed) run.note(`${name}: ${REOPEN}`);
        if (this.deps.dryRun !== true) await this.deps.inbox.store.acted(latest.posted.id, chosen);
        return NOTHING;
      }
      if (busy !== undefined) {
        run.note(`${name}: not closed yet, ${busy}`);
        return NOTHING;
      }
      // The manager may have added a ticket or asked something, or the owner changed the answer, since this run read them.
      const now = await run.reread();
      const current = await this.deps.inbox.store.get(latest.posted.id);
      const asked = (await this.deps.inbox.store.list({ track: name, status: "open" })).some((d) => !isClerkCloseQuestion(d));
      if (asked || !now.fresh || idOf(now.track) !== id || current.answer?.at !== latest.answer?.at || current.status !== "answered") {
        run.note(`${name}: not closed yet, it changed or could not be read again; followed next run`);
        return NOTHING;
      }
      return this.close(latest, now.track, run);
    }

    if (busy !== undefined) return NOTHING;
    run.act(`ask in the inbox whether to close ${name}`);
    if (this.deps.dryRun !== true) await this.deps.inbox.post(question(run.track, id, gates), { clerk: true });
    return NOTHING;
  }

  /** Withdraws the questions no one acted on about tracks that are no longer listed here. */
  async dropUnlisted(tracks: readonly TicketRef[], run: Pick<FinishedTrackRun, "act" | "note">): Promise<void> {
    for (const d of (await this.listed()).filter(isClerkCloseQuestion)) {
      if (tracks.some((t) => sameTicket(t, parseTicketRef(d.posted.track)))) continue;
      await this.withdraw(d, TRACK_GONE, run);
    }
  }

  /**
   * Closes the track. It leaves the list only once the steps before it worked:
   * until then the next run tries again, and each step can be repeated. The
   * answer is marked acted on last, so a ticket that opens again after a failed
   * step still withdraws it.
   */
  private async close(decision: Decision, track: Track, run: FinishedTrackRun): Promise<{ closed: boolean; stopped: string[] }> {
    const name = formatTicketRef(track.ref);
    const dry = this.deps.dryRun === true;
    const stopped: string[] = [];
    try {
      if (!track.closed) {
        run.act(`close ${name} (you answered ${decision.posted.id})`);
        if (!dry) await this.deps.pulls.closeIssue(track.ref);
      }
      for (const { record } of run.sessions) {
        if (record.role !== "manager" || !sameTicket(parseTicketRef(record.ref), track.ref)) continue;
        run.act(`stop ${record.name} (${name} is finished)`);
        if (dry) continue;
        await this.deps.sessions.stop(record.name);
        stopped.push(record.name);
      }
      run.act(`remove ${name} from the tracks here`);
      if (!dry) await this.deps.removeTrack(track.ref);
    } catch (error) {
      run.note(`${name}: could not be closed all the way (${errorReason(error)}); tried again next run`);
      return { closed: false, stopped };
    }
    if (dry) return { closed: false, stopped };
    try {
      await this.deps.inbox.store.acted(decision.posted.id, "close");
    } catch (error) {
      // The track is gone, so the next run withdraws the question.
      run.note(`${name}: closed, but ${decision.posted.id} could not be marked acted on (${errorReason(error)})`);
    }
    return { closed: true, stopped };
  }

  /** Takes back a question no one acted on, unless it was answered since it was read. An answer to keep the track stays. */
  private async withdraw(d: Decision, reason: string, run: Pick<FinishedTrackRun, "act" | "note">): Promise<void> {
    if (d.status === "withdrawn" || d.acted !== undefined || (d.answer !== undefined && d.answer.chosen !== "close")) return;
    run.act(`withdraw ${d.posted.id}: ${reason}`);
    if (this.deps.dryRun === true) return;
    try {
      await this.deps.inbox.store.withdraw(d.posted.id, reason, { answerAt: d.answer?.at });
    } catch (error) {
      run.note(`${d.posted.id} could not be withdrawn (${errorReason(error)}); tried again next run`);
    }
  }

  /** Every decision, listed once per run. */
  private listed(): Promise<Decision[]> {
    return (this.decisions ??= this.deps.inbox.store.list());
  }
}

/** The track's own gates that are not looser than their defaults: removing the track drops them (SPEC "Removing a track"). */
function ownStricterGates(entry: TrackEntry): string[] {
  return GATE_NAMES.filter((name) => entry.gateSources[name] === "track" && !gateLooser(name, entry.switches[name]));
}

/** The question's fact about them. A question that does not hold it word for word is asked again. */
function gatesFact(gates: readonly string[]): string {
  return `Closing drops what this track sets itself: ${gates.join(", ")}; adding the track again later starts without it`;
}

/** The question. Only fixed words, refs, counts and URLs go in: no title or other text from the tracker. */
function question(track: Track, id: string, gates: readonly string[]): Record<string, unknown> {
  const name = formatTicketRef(track.ref);
  const count = track.tickets.length;
  const tickets = count === 1 ? "Its one ticket is" : `All ${count} of its tickets are`;
  return {
    id,
    track: name,
    session: "clerk",
    kind: "approval",
    question: `${tickets} closed. Close the track ${name}?`,
    why: "Only you know whether more work is coming for this track. Klyro closes a track only with your go-ahead.",
    evidence: [
      { fact: `${tickets} closed, no worker of this track is running and no other question of it is open`, source: track.url },
      ...(track.closed ? [{ fact: `${name} itself is already closed`, source: track.url }] : []),
      ...(gates.length > 0 ? [{ fact: gatesFact(gates), source: "tracks.json" }] : []),
    ],
    options: [
      {
        id: "close",
        label: "Close the track",
        effect: `Klyro checks once more that every ticket is closed, ${track.closed ? "" : `closes ${name} as completed, `}stops its manager and removes the track from Klyro.`,
        example: `${name} is gone from the Now page within about ten minutes. To run it again, reopen the issue and add it with klyro track add ${name}.`,
      },
      {
        id: "keep",
        label: "Keep it open",
        effect: "Nothing changes. Klyro asks again only after the track got new tickets and all of them are closed.",
        example: "You add two more tickets next week, and the same manager briefs them.",
      },
    ],
    recommended: "close",
    recommendedBecause: "Nothing is left to do on it, and its manager keeps a session open for no work.",
    meanwhile: "The track stays as it is. A new or reopened ticket withdraws this question.",
    ...(gates.length > 0 ? { askFirst: "loosen-access" } : {}),
  };
}

/** Whether `id` is `base` or a later ask of it, `base-<n>`. */
function isUnder(id: string, base: string): boolean {
  return id === base || (id.startsWith(`${base}-`) && /^\d+$/.test(id.slice(base.length + 1)));
}

/** Which ask of `base` a decision is: 1 for `base` itself. */
function askNumber(d: Decision, base: string): number {
  return d.posted.id === base ? 1 : Number(d.posted.id.slice(base.length + 1));
}
