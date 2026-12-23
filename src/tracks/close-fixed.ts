import type { CodeHost } from "../codehost/codehost.js";
import type { DecisionStore } from "../decisions/store.js";
import { githubParts } from "../github/refs.js";
import { formatChangeRef, formatTicketRef, parseTicketRef, sameTicket, type TicketRef } from "../refs.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import type { SessionRegistry } from "../sessions/registry.js";
import type { TicketStatus } from "../tickets/status.js";
import type { Tracker } from "../tracker/tracker.js";
import type { TrackRegistry } from "./registry.js";

export interface CloseFixedDeps {
  readonly tracker: Pick<Tracker, "owner" | "readTicket" | "listOpenBy" | "setStatus" | "comment" | "closeTicket">;
  readonly host: Pick<CodeHost, "changesClosing">;
  readonly tracks: Pick<TrackRegistry, "list">;
  readonly decisions: Pick<DecisionStore, "list">;
  readonly sessions: Pick<SessionRegistry, "list">;
}

/** A ticket nobody works on yet: any later status has a worker, a PR or a result to settle first. */
const UNSTARTED: readonly TicketStatus[] = ["new", "ready"];

/**
 * Closes a ticket whose problem is already gone, with `note` as its comment
 * (`klyro ticket close`). A manager runs it without asking the owner, and it
 * read GitHub text to get there, so code holds the limits: an open ticket in
 * a repo that has a track here, opened by the owner, `new` or `ready`, with
 * no session, open change or open decision. That the problem is gone is the
 * caller's own check. The status moves first, only from `new` or `ready`, so
 * the runner cannot claim the ticket meanwhile; it goes back when the comment
 * or the close fails.
 */
export async function closeFixed(ref: TicketRef, note: string, deps: CloseFixedDeps): Promise<void> {
  if (note.trim() === "") throw new InvalidRequest("the note is empty; write what fixed it and how you checked");
  const name = formatTicketRef(ref);
  const refuse = (why: string): never => {
    throw new Refusal(`${name} ${why}, so it is not closed; post a decision if the owner should close it`);
  };
  const { owner, repo } = githubParts(ref);
  const home = `${owner}/${repo}`.toLowerCase();
  const tracks = await deps.tracks.list();
  if (tracks.some((t) => sameTicket(t.ref, ref))) refuse("is a track");
  if (!tracks.map((t) => githubParts(t.ref)).some((at) => `${at.owner}/${at.repo}`.toLowerCase() === home)) refuse("is in a repo with no track here");

  const { ticket } = await deps.tracker.readTicket(ref);
  if (ticket.closed) refuse("is closed already");
  if (ticket.statusProblem !== undefined) refuse(`has no clear status (${ticket.statusProblem})`);
  if (!UNSTARTED.includes(ticket.status)) refuse(`is ${ticket.status}, not new or ready`);
  const byOwner = await deps.tracker.listOpenBy({ owner, repo }, await deps.tracker.owner(), "1970-01-01T00:00:00Z");
  if (!byOwner.some((t) => sameTicket(t.ref, ref))) refuse("was not opened by the owner");
  if ((await deps.sessions.list()).some((s) => s.role === "worker" && names(s.ref, ref))) refuse("has a worker session");
  const change = (await deps.host.changesClosing(ref)).find((c) => c.state === "open");
  if (change !== undefined) refuse(`has the open change ${formatChangeRef(change.ref)}`);
  const decision = (await deps.decisions.list({ status: "open" })).find((d) => names(d.posted.ticket, ref));
  if (decision !== undefined) refuse(`has the open decision ${decision.posted.id}`);

  await deps.tracker.setStatus(ref, "done", { from: UNSTARTED });
  try {
    await deps.tracker.comment(ref, note);
    await deps.tracker.closeTicket(ref);
  } catch (error) {
    await deps.tracker.setStatus(ref, ticket.status).catch(() => {});
    throw error;
  }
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
