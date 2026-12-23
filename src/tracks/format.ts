import { countByStatus, nextStartable, type Ticket, whyNotStartable } from "../tickets/model.js";
import { formatTicketRef } from "../refs.js";
import { STATUSES } from "../tickets/status.js";
import { isUrgent, marksFor } from "../tracker/marks.js";
import { safeText } from "../text.js";
import { claimOrder } from "./claim-order.js";
import type { TrackSwitches } from "./registry.js";
import type { TrackView } from "./service.js";

/** One block per track: header, switches, then a row per ticket. `waiting` is `waitingCounts` over the tracks the command read. */
export function formatTrack(view: TrackView, waiting: ReadonlyMap<string, number>): string {
  const { track } = view;
  const lines = [`${formatTicketRef(track.ref)}  ${safeText(track.title)}${track.closed ? "  (closed)" : ""}`];
  lines.push(`  ${safeText(track.url)}`);
  if (!view.fresh) lines.push(`  GitHub is rate limited; showing the copy read ${track.fetchedAt}`);
  if (!track.labelled) lines.push(`  not labelled ${marksFor(track.ref.provider).track}`);
  if (track.ticketsTruncated) lines.push(`  has more sub-issues than Klyro reads; only the first ${track.tickets.length} are shown`);
  if (view.entry === undefined) lines.push(`  not a track on this machine; \`klyro track add ${formatTicketRef(track.ref)}\` adds it`);
  else lines.push(`  switches: ${formatSwitches(view.entry.switches)}`);
  const counts = countByStatus(track);
  lines.push(`  ${STATUSES.map((status) => `${status} ${counts[status]}`).join(" · ")}`);
  lines.push(`  next: ${nextLine(view, waiting)}`);
  if (track.tickets.length === 0) {
    lines.push(`  no sub-issues yet`);
    return lines.join("\n");
  }
  const refWidth = Math.max(...track.tickets.map((t) => formatTicketRef(t.ref).length));
  for (const [index, ticket] of track.tickets.entries()) {
    lines.push(`  ${String(index + 1).padStart(2)}. ${formatTicketRef(ticket.ref).padEnd(refWidth)}  ${ticket.status.padEnd(7)}  ${safeText(ticket.title)}`);
    for (const note of ticketNotes(ticket)) lines.push(`      ${" ".repeat(refWidth)}  ${note}`);
  }
  return lines.join("\n");
}

/** What the runner would claim next, and why nothing when it would claim nothing. */
function nextLine(view: TrackView, waiting: ReadonlyMap<string, number>): string {
  const next = nextStartable(view.track, claimOrder(waiting));
  if (view.track.closed) return "nothing, the track is closed";
  if (view.entry === undefined) return "nothing, not a track on this machine";
  if (view.entry.switches.paused) return "nothing, the track is paused";
  if (next === undefined) return "nothing startable";
  return view.fresh ? formatTicketRef(next.ref) : `${formatTicketRef(next.ref)} (from the cached copy; may be out of date)`;
}

function ticketNotes(ticket: Ticket): string[] {
  const notes: string[] = [];
  if (isUrgent(ticket) && !ticket.closed) notes.push("urgent");
  if (ticket.statusProblem !== undefined) notes.push(`! ${safeText(ticket.statusProblem)}`);
  const open = ticket.blockedBy.filter((b) => !b.closed);
  if (open.length > 0) notes.push(`blocked by ${open.map((b) => formatTicketRef(b.ref)).join(", ")}`);
  if (ticket.blockersUnread > 0) notes.push(`${ticket.blockersUnread} blocker(s) Klyro cannot read`);
  if (ticket.status === "ready" && whyNotStartable(ticket) === undefined) notes.push("startable");
  if (ticket.askBeforeMerge) notes.push("asks before merge");
  return notes;
}

export function formatSwitches(switches: TrackSwitches): string {
  return Object.entries(switches)
    .map(([name, value]) => `${name}=${String(value)}`)
    .join(" ");
}
