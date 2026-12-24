// The rule for which tickets move without the owner, without React.
import type { DecisionViewJson, NowView, TicketCard, TrackBoard } from "../../../../src/web/shared";
import { groupOf } from "../../decision-groups";
import { ticketState } from "../now/ticket-state";

/** The most that show at once. */
const MOST = 5;

/** A ticket that moves by itself. */
export interface MovingTicket {
  readonly ref: string;
  readonly title: string;
  readonly url: string;
  /** Where it stands, in the board's words. */
  readonly state: string;
  readonly track: string;
}

/** Whether nothing in its worker's activity stops a ticket. In review a worker's turn ends as a rule, and the ticket goes on without it. */
function moves({ activity }: TicketCard, status: "review" | "working"): boolean {
  if (status === "working") return activity?.state === "working";
  return activity === undefined || activity.state === "working" || activity.state === "idle";
}

/**
 * At most five tickets that move without the owner: in review or building, on a track that runs and could be read, and
 * named by nothing that waits for the owner. The tracks take turns, so that a busy one does not hide the others.
 */
export function movingTickets(now: NowView | undefined, decisions: readonly DecisionViewJson[]): MovingTicket[] {
  // Without the sessions nothing tells what a worker does.
  if (now === undefined || now.sessionsError !== undefined) return [];
  const asked = [...now.needsYou.map((entry) => entry.ticket), ...decisions.filter((v) => groupOf(v) === "open").map((v) => v.decision.posted.ticket)];
  // Refs are compared ignoring case. A ticket is out when it waits for the owner or a track before this one has it.
  const out = new Set(asked.flatMap((ref) => (ref === undefined ? [] : [ref.toLowerCase()])));
  const at = Date.parse(now.at);

  const ofTrack = (board: TrackBoard): MovingTicket[] =>
    (["review", "working"] as const).flatMap((status) =>
      board.columns[status].flatMap((card) => {
        const key = card.ref.toLowerCase();
        if (card.closed || card.problem !== undefined || !moves(card, status) || out.has(key)) return [];
        out.add(key);
        return [{ ref: card.ref, title: card.title, url: card.url, state: ticketState({ card, status }, at), track: board.ref }];
      }),
    );
  const tracks = now.tracks.filter((board) => !board.paused && board.error === undefined).map(ofTrack);

  const turns = Math.min(MOST, Math.max(0, ...tracks.map((tickets) => tickets.length)));
  return Array.from({ length: turns }, (_, turn) => tracks.flatMap((tickets) => tickets.slice(turn, turn + 1)))
    .flat()
    .slice(0, MOST);
}
