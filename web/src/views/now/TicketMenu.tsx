import { parseTicketRef, ticketChangesUrl, ticketShortId } from "../../../../src/refs";
import type { TicketCard, TicketStatusName, TrackBoard } from "../../../../src/web/shared";
import { useActions } from "../../action-dialog";
import { specs } from "../../action-specs";
import { Menu, type MenuItem } from "../../components";

/** A ticket's PR, found by the branch its worker pushes (`klyro/<n>`). */
function pullsLink(card: TicketCard): string {
  try {
    const ticket = parseTicketRef(card.ref);
    return ticketChangesUrl(ticket, `klyro/${ticketShortId(ticket)}`);
  } catch {
    return card.url;
  }
}

/** Only an https URL opens in a new tab; one that does not parse counts as not https. */
function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

/** A menu item that opens `url` in a new tab, without giving the page a handle back; off unless the URL is https. */
function opener(label: string, url: string): MenuItem {
  const safe = isHttps(url);
  return {
    label,
    disabled: !safe,
    onSelect: () => {
      if (safe) window.open(url, "_blank", "noopener,noreferrer");
    },
  };
}

/** The small menu on each card: status, start a worker, approve the merge, open the issue or its PR. */
export function TicketMenu({ card, status, board }: { card: TicketCard; status: TicketStatusName; board: TrackBoard }) {
  const { ask, canAct } = useActions();
  // A ready ticket is claimed through the runner's checks; a working one whose worker is gone gets a new worker on the same track.
  const restart = status === "working" && card.activity?.state === "no-worker";
  const merging = status === "review" || status === "held";
  const items: MenuItem[] = [];
  if (canAct) items.push({ label: "Set status", onSelect: () => ask(specs.setStatus(card.ref, status)) });
  if (canAct && status === "ready") items.push({ label: "Start worker", onSelect: () => ask(specs.claim(card.ref)) });
  if (canAct && restart) items.push({ label: "Restart worker", onSelect: () => ask(specs.start("worker", card.ref, board.ref)) });
  if (canAct && merging && !board.requireSignature) items.push({ label: "Approve merge", onSelect: () => ask(specs.approveMerge(card.ref)) });
  if (merging && board.requireSignature) {
    items.push({
      label: "Approve on Decisions (signed)",
      onSelect: () => {
        history.pushState(null, "", "/decisions");
        dispatchEvent(new PopStateEvent("popstate"));
      },
    });
  }
  items.push(opener("Open issue", card.url));
  if (status !== "new" && status !== "ready") items.push(opener("Open PR", pullsLink(card)));
  return <Menu label={`Actions for ${card.ref}`} icon="…" items={items} />;
}
