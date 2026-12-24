import type { MouseEvent, ReactNode } from "react";
import type { NeedItem, RelatedLink } from "../../../../src/web/shared";
import { useActions } from "../../action-dialog";
import { specs } from "../../action-specs";
import { Button, type ButtonProps, LinkRow, SidePanel } from "../../components";
import { relatedTarget } from "../../related";
import { useTrackNames } from "../../track-names";
import type { OpenTicket } from "./open-ticket";
import { STATUS_WORDS, standing } from "./ticket-state";

/** The open ticket: where it stands, every action and every link. Every text of it is text, some of it from GitHub or a session. */
export function TicketPanel({ ticket, onClose }: { ticket: OpenTicket; onClose: () => void }) {
  const { ask, canAct } = useActions();
  const { nameOf } = useTrackNames();
  const { place, entry, now, gone } = ticket;
  const { card, status, board } = place;
  const live = gone === undefined;
  return (
    <SidePanel title={card.title} onClose={onClose}>
      <p className="muted now-panel-about">
        <span title={card.ref}>{card.ref.replace(/^.*#/, "#")}</span>, <span title={board.ref}>{nameOf(board.ref)}</span>
      </p>
      <p className="muted now-said" role="status">
        {gone ?? ""}
      </p>
      <p className="now-standing">{standing(place, entry, now)}</p>
      {live && <Actions ticket={ticket} />}
      <div className="now-status">
        <span className="now-status-label">Status</span> <span className="now-status-value">{STATUS_WORDS[status]}</span>
        {live && canAct && (
          <Button variant="text" onClick={() => ask(specs.setStatus(card.ref, status))}>
            Change
          </Button>
        )}
      </div>
      <Links related={card.related ?? []} />
    </SidePanel>
  );
}

/** A link of this app that shows without a page load. A click with a modifier key, or another button, is the browser's. */
function openInApp(event: MouseEvent<HTMLAnchorElement>, href: string): void {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
  event.preventDefault();
  history.pushState(null, "", href);
  dispatchEvent(new PopStateEvent("popstate"));
}

/** Where the Inbox shows an entry: at the decision that asks the same, else at the entry itself. */
function inboxHref(entry: NeedItem): string {
  const id = entry.decision ?? entry.id;
  return id === undefined ? "/inbox" : `/inbox?id=${encodeURIComponent(id)}`;
}

/** The ticket's live worker session, when its link is one the page would open. */
function workerSession(related: readonly RelatedLink[] | undefined): { readonly name: string; readonly href: string } | undefined {
  for (const link of related ?? []) {
    if (link.kind !== "worker-session") continue;
    const target = relatedTarget(link);
    if (target.open === "app") return { name: link.label, href: target.href };
  }
  return undefined;
}

type Variant = NonNullable<ButtonProps["variant"]>;

/** One of the panel's buttons. The key says what it does, so that a button never turns into another one under the pointer or the focus. */
interface Action {
  readonly key: string;
  readonly text?: boolean;
  readonly show: (variant: Variant) => ReactNode;
}

function Actions({ ticket: { place, entry } }: { ticket: OpenTicket }) {
  const { ask, canAct } = useActions();
  const { card, status, board } = place;
  const { ref } = card;
  const merging = status === "review" || status === "held";
  const session = workerSession(card.related);

  const button = (label: string, spec: () => Parameters<typeof ask>[0], text = false): Action => ({
    key: label,
    text,
    show: (variant) => (
      <Button variant={variant} onClick={() => ask(spec())}>
        {label}
      </Button>
    ),
  });
  const link = (label: string, href: string, onClick?: (event: MouseEvent<HTMLAnchorElement>) => void): Action => ({
    key: label,
    show: (variant) => (
      <a className={`k-button k-button-${variant} now-button-link`} href={href} onClick={onClick}>
        {label}
      </a>
    ),
  });

  const actions: Action[] = [];
  if (entry !== undefined) {
    const href = inboxHref(entry);
    actions.push(link(entry.kind === "decision" || entry.kind === "held" ? "Answer in the Inbox" : "Open in the Inbox", href, (event) => openInApp(event, href)));
  }
  // A ready ticket is claimed through the runner's checks; a working one whose worker is gone gets a new worker on the same track.
  if (canAct && status === "ready") actions.push(button("Start worker", () => specs.claim(ref)));
  if (canAct && status === "working" && card.activity?.state === "no-worker") actions.push(button("Restart worker", () => specs.start("worker", ref, board.ref)));
  if (canAct && merging && !board.requireSignature) actions.push(button("Approve merge", () => specs.approveMerge(ref)));
  // A page load, as every link to a session: only then does the Sessions page get the policy its terminal needs.
  if (session !== undefined) actions.push(link("Open terminal", session.href));
  if (canAct && session !== undefined) actions.push(button("Send a message", () => specs.send(session.name)));
  if (canAct && status === "ready") actions.push(button("Put on hold", () => specs.hold(ref)));
  if (canAct && card.closed !== true) actions.push(button(card.urgent ? "Remove priority" : "Prioritize", () => specs.priority(ref, !card.urgent, card.blockers), true));

  const main = actions.findIndex((a) => a.text !== true);
  return (
    <>
      {actions.length > 0 && (
        <ul className="now-actions">
          {actions.map((a, i) => (
            <li key={a.key}>{a.show(a.text === true ? "text" : i === main ? "primary" : "secondary")}</li>
          ))}
        </ul>
      )}
      {merging && board.requireSignature && entry === undefined && (
        <p className="muted">
          If Klyro asks you about its merge, you answer in{" "}
          <a href="/inbox" onClick={(event) => openInApp(event, "/inbox")}>
            the Inbox
          </a>
          , with your passkey.
        </p>
      )}
    </>
  );
}

const LINKS: ReadonlyArray<{ readonly kind: RelatedLink["kind"]; readonly label: string }> = [
  { kind: "ticket", label: "Ticket and brief" },
  { kind: "change", label: "Pull request" },
  { kind: "worker-session", label: "Session" },
  { kind: "ci-run", label: "CI run" },
  { kind: "track", label: "Track" },
];

/** Where the ticket leads, a row each; one that does not open says why. */
function Links({ related }: { related: readonly RelatedLink[] }) {
  const { nameOf } = useTrackNames();
  return LINKS.flatMap(({ kind, label }) =>
    related
      .filter((link) => link.kind === kind)
      .map((link, i) => {
        const key = `${label}${i}`;
        const target = relatedTarget(link);
        if (target.open === "none") {
          return (
            <p key={key} className="muted now-missing">
              {label} ({target.reason})
            </p>
          );
        }
        const value = link.kind === "track" ? nameOf(link.label) : link.label;
        return <LinkRow key={key} label={label} value={value === label ? undefined : value} to={target.href} />;
      }),
  );
}
