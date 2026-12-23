import type { CodeHost } from "../codehost/codehost.js";
import type { DecisionStore } from "../decisions/store.js";
import type { EventBus } from "../events/bus.js";
import { isReallyInside } from "../plugin/helper-guard.js";
import { formatChangeRef, formatTicketRef, parseTicketRef, sameTicket, type TicketRef, ticketRepoKey } from "../refs.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import type { SessionRegistry } from "../sessions/registry.js";
import type { TicketStatus } from "../tickets/status.js";
import type { Tracker } from "../tracker/tracker.js";
import type { TrackRegistry } from "./registry.js";

export interface CloseFixedDeps {
  readonly tracker: Pick<Tracker, "readTicket" | "readBrief" | "setStatus" | "comment" | "closeTicket">;
  readonly host: Pick<CodeHost, "changesClosing">;
  readonly tracks: Pick<TrackRegistry, "list">;
  readonly decisions: Pick<DecisionStore, "list">;
  readonly sessions: Pick<SessionRegistry, "list">;
  readonly events: Pick<EventBus, "append">;
  /** The session that closes it, a manager in `sessions`; undefined for the owner. */
  readonly session?: string;
  /** The folder the command runs in. */
  readonly cwd: string;
}

/** A ticket nobody works on yet: any later status has a worker, a PR or a result to settle first. */
const UNSTARTED: readonly TicketStatus[] = ["new", "ready"];

/** The most of the note the event keeps; the comment on the ticket has all of it. */
const MAX_REASON = 300;

/**
 * Closes a ticket whose problem is already gone, with `note` as its comment
 * (`klyro ticket close`). A manager runs it without asking the owner, and it
 * read GitHub text to get there, so code holds the limits: an open ticket in
 * a repo that has a track here, opened by the owner, `new` or `ready`, with
 * no session, open change or open decision. A manager closes only a ticket of
 * its own track, or one on no track here in its track's repo. That the
 * problem is gone is the caller's own check. The status moves first, only
 * from `new` or `ready`, so the runner cannot claim the ticket meanwhile; it
 * goes back when the close fails. The comment comes after the close, so a
 * ticket that stays open never says it is fixed, and a retry posts nothing
 * twice. Each close is a `ticket-closed` event with its reason,
 * which the Shipped view shows the owner, so a wrong one is noticed.
 */
export async function closeFixed(ref: TicketRef, note: string, deps: CloseFixedDeps): Promise<void> {
  if (note.trim() === "") throw new InvalidRequest("the note is empty; write what fixed it and how you checked");
  const name = formatTicketRef(ref);
  const refuse = (why: string): never => {
    throw new Refusal(`${name} ${why}, so it is not closed; post a decision if the owner should close it`);
  };
  const tracks = await deps.tracks.list();
  if (tracks.some((t) => sameTicket(t.ref, ref))) refuse("is a track");
  const inRepo = tracks.filter((t) => ticketRepoKey(t.ref) === ticketRepoKey(ref));
  if (inRepo.length === 0) refuse("is in a repo with no track here");

  const { ticket, parent } = await deps.tracker.readTicket(ref);
  if (ticket.closed) refuse("is closed already");
  if (ticket.statusProblem !== undefined) refuse(`has no clear status (${ticket.statusProblem})`);
  if (!UNSTARTED.includes(ticket.status)) refuse(`is ${ticket.status}, not new or ready`);
  const sessions = await deps.sessions.list();
  // Its own track, or for a ticket on no track here, one in its repo: for a manager, only its own.
  const parentTrack = tracks.find((t) => parent !== undefined && sameTicket(t.ref, parent));
  let candidates = parentTrack !== undefined ? [parentTrack] : inRepo;
  if (deps.session !== undefined) {
    const manager = sessions.find((s) => s.name === deps.session && s.role === "manager");
    if (manager === undefined) return refuse("can be closed only by the owner or a manager in Klyro's session list");
    // KLYRO_SESSION is the caller's word; the folder it runs in must be that manager's too.
    if (!(await isReallyInside(manager.cwd, deps.cwd))) throw new Refusal(`${name} is not closed: this command does not run in the folder of the session ${manager.name}; run it in ${manager.cwd}`);
    candidates = candidates.filter((t) => names(manager.ref, t.ref));
  }
  const [track] = candidates;
  if (track === undefined) return refuse("is not on your track");
  const { author, viewer } = await deps.tracker.readBrief(ref);
  if (author?.toLowerCase() !== viewer.toLowerCase()) refuse("was not opened by the owner");
  if (sessions.some((s) => s.role === "worker" && names(s.ref, ref))) refuse("has a worker session");
  const change = (await deps.host.changesClosing(ref)).find((c) => c.state === "open");
  if (change !== undefined) refuse(`has the open change ${formatChangeRef(change.ref)}`);
  const decision = (await deps.decisions.list({ status: "open" })).find((d) => names(d.posted.ticket, ref));
  if (decision !== undefined) refuse(`has the open decision ${decision.posted.id}`);

  await deps.tracker.setStatus(ref, "done", { from: UNSTARTED });
  try {
    await deps.tracker.closeTicket(ref);
  } catch (error) {
    await deps.tracker.setStatus(ref, ticket.status).catch(() => {});
    throw error;
  }
  // Closed from here on: a step that fails is reported, and the other still runs.
  const missed: string[] = [];
  await deps.tracker.comment(ref, note).catch((error: unknown) => void missed.push(`its closing comment was not posted (${(error as Error).message})`));
  const reason = note.trim().replace(/\s+/g, " ");
  try {
    const detail = `closed as already fixed by ${deps.session ?? "the owner"}: ${reason.length > MAX_REASON ? `${reason.slice(0, MAX_REASON)}…` : reason}`;
    await deps.events.append(track.ref, [{ type: "ticket-closed", ticket: name, ...(deps.session !== undefined ? { session: deps.session } : {}), detail }]);
  } catch (error) {
    missed.push(`the event that shows it to the owner was not written (${(error as Error).message})`);
  }
  if (missed.length > 0) throw new Error(`${name} is closed, but ${missed.join(", and ")}. Do not close it again; tell the owner in a decision.`);
}

/** Whether a kept ref text names the ticket; one that cannot be read names none. */
function names(text: string | undefined, ref: TicketRef): boolean {
  if (text === undefined) return false;
  try {
    return sameTicket(parseTicketRef(text), ref);
  } catch {
    return false;
  }
}
