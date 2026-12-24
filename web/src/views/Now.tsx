import { useLayoutEffect, useRef } from "react";
import type { HealthItem, NeedItem, NowView, TicketCard, TrackBoard } from "../../../src/web/shared";
import { TICKET_STATUSES } from "../../../src/web/shared";
import { ActionButton } from "../action-button";
import { useActions } from "../action-dialog";
import { ago, api } from "../api";
import { Badge, type BadgeTone, EmptyState, ErrorState, ListDetail, LoadingState } from "../components";
import { FocusKeeper } from "../focus-keeper";
import { useTrackNames } from "../track-names";
import { usePoll } from "../usePoll";
import { AddTrack } from "./now/AddTrack";
import { Jobs } from "./now/Jobs";
import { Manager } from "./now/Manager";
import { useOpenTicket } from "./now/open-ticket";
import { prioritizedFirst } from "./now/priority";
import { entryFor, type Place, ticketState } from "./now/ticket-state";
import { TicketPanel } from "./now/TicketPanel";
import "./now/now.css";
import { SessionTable } from "./Sessions";

/** Done tickets are many and old; the board shows the newest few. */
const DONE_SHOWN = 5;
/** Working and review show this many cards per track, the ones that most need a look first. */
const ACTIVE_SHOWN = 5;
const CAPPED: ReadonlySet<string> = new Set(["working", "review"]);

/** A card whose worker is anything but working: waiting, idle, retrying, stalled, quiet or missing. */
function stuck(card: TicketCard): boolean {
  return card.activity !== undefined && card.activity.state !== "working";
}

/** A problem first, then a stuck worker, then blocked, then asks before merge; otherwise the board's own order. */
function needsLook(card: TicketCard): number {
  if (card.problem !== undefined) return 0;
  if (stuck(card)) return 1;
  if (card.blocked) return 2;
  if (card.askBeforeMerge) return 3;
  return 4;
}

/** The cards a column shows. Where it shows only some, the prioritized ones come first. */
function shownCards(status: string, cards: readonly TicketCard[]): readonly TicketCard[] {
  if (status === "done") return prioritizedFirst([...cards].reverse()).slice(0, DONE_SHOWN);
  if (!CAPPED.has(status)) return cards;
  return prioritizedFirst([...cards].sort((a, b) => needsLook(a) - needsLook(b))).slice(0, ACTIVE_SHOWN);
}

const OPEN_CARD = '.now-ticket[aria-pressed="true"]';

/** The open item's Back where it shows, on a phone, and its Close elsewhere. */
function closer(): HTMLElement | null {
  const back = document.querySelector<HTMLElement>(".k-list-detail-item .k-list-detail-back");
  return back !== null && getComputedStyle(back).display !== "none" ? back : document.querySelector<HTMLElement>(".k-list-detail-item .k-side-panel-close");
}

const keepsFocus = (at: Element) => at.closest(`.k-list-detail-item, ${OPEN_CARD}`) !== null;
/** An open card that moved to another column hands the focus to its new one. */
const focusTarget = (lost: Element) => (lost.closest(".now-ticket") === null ? null : document.querySelector<HTMLElement>(OPEN_CARD)) ?? closer();

/**
 * The heading that takes the focus as a ticket closes whose card no column shows. ListDetail then falls back on the
 * first button of its list, which can be a manager's. This runs after ListDetail's own effect, as its parent's.
 */
function useTracksHeading(open: boolean) {
  const heading = useRef<HTMLHeadingElement>(null);
  const wasOpen = useRef(false);
  const card = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const list = heading.current?.closest(".k-list-detail-list");
    const closed = wasOpen.current && !open;
    wasOpen.current = open;
    if (open) card.current = list?.querySelector(OPEN_CARD) ?? null;
    if (!closed || card.current?.isConnected === true) return;
    const { activeElement } = document;
    if (activeElement !== null && activeElement === list?.querySelector("button")) heading.current?.focus();
  });
  return heading;
}

export function Now() {
  // GitHub's labels and the setup checks send no event, so the board is also read every 30 seconds while the tab shows;
  // the server reads a track from GitHub at most once a minute and runs the checks at most every five.
  const polled = usePoll(() => api<NowView>("/api/now"), 30_000, { always: true });
  const data = polled.data;
  // The dialog's host renders its users again as the dialog closes, which FocusKeeper waits for.
  useActions();
  const { opened, unknown, isOpen, open, close } = useOpenTicket(data);
  const tracksHeading = useTracksHeading(opened !== undefined);
  return (
    <section className={opened === undefined ? "view now" : "view now now-open"}>
      <div className="view-head">
        <h1>Now</h1>
        <div className="head-tools">
          {data !== undefined && <span className="muted">Updated {ago(data.at)}</span>}
          <Jobs />
        </div>
      </div>
      <p className="muted now-inbox">
        <a href="/inbox">What needs you is in the Inbox.</a>
      </p>
      {polled.error !== undefined && <ErrorState title="Could not load" message={polled.error} onRetry={polled.reload} />}
      <p className="muted now-said" role="status">
        {unknown && (data?.tracks.some((t) => t.error !== undefined) ? "Klyro could not read every track, so it cannot find that ticket now." : "That ticket is on no track here.")}
      </p>
      {data === undefined && polled.error === undefined && <LoadingState />}
      {data !== undefined && (
        <ListDetail
          shape="panel"
          listLabel="Board"
          list={
            <>
              <section aria-labelledby="tracks">
                <h2 id="tracks" ref={tracksHeading} tabIndex={-1}>
                  Tracks
                </h2>
                {data.tracks.length === 0 && <EmptyState title="No tracks yet. Add a parent issue below to run it as a track." />}
                {data.tracks.map((t) => (
                  <Board key={t.ref} board={t} view={data} isOpen={isOpen} onOpen={open} />
                ))}
                <AddTrack />
              </section>

              <section aria-labelledby="sessions">
                <h2 id="sessions">Sessions</h2>
                {data.sessionsError !== undefined && <ErrorState title="Could not list sessions" message={data.sessionsError} />}
                <SessionTable caption="All sessions" sessions={data.sessions} now={Date.parse(data.at)} />
              </section>

              <section aria-labelledby="health-summary">
                <h2 id="health-summary">Health</h2>
                <HealthSummary items={data.health} />
              </section>
            </>
          }
          detail={
            opened !== undefined && (
              <FocusKeeper keeps={keepsFocus} target={focusTarget}>
                <TicketPanel key={`${opened.place.board.ref} ${opened.ref}`.toLowerCase()} ticket={opened} onClose={close} />
              </FocusKeeper>
            )
          }
          onClose={close}
        />
      )}
    </section>
  );
}

/** A compact summary: the failed checks, one line each. A manager's warning is an item in the Inbox; a setup check's warning and its fixes are on the Health page. */
function HealthSummary({ items }: { items: readonly HealthItem[] }) {
  const problems = items.filter((h) => h.status === "fail");
  const warnings = items.filter((h) => h.status === "warn").length;
  return (
    <>
      {problems.length === 0 ? (
        <EmptyState title={warnings === 0 ? `All ${items.length} checks are ok.` : "No check failed."} />
      ) : (
        <ul className="now-health">
          {problems.map((h) => (
            <Health key={h.name} item={h} />
          ))}
        </ul>
      )}
      <p className="muted small">
        <a href="/system?tab=health">Every check, and the buttons that fix them, on the Health page</a>
      </p>
    </>
  );
}

const HEALTH_TONE: Record<HealthItem["status"], BadgeTone> = { ok: "good", warn: "warn", fail: "bad" };

function Health({ item }: { item: HealthItem }) {
  return (
    <li>
      <Badge tone={HEALTH_TONE[item.status]}>{item.status}</Badge>
      <strong>{item.name}</strong>
      <span className="now-health-detail">
        {item.detail}
        {item.actions?.map((a, i) => (
          <ActionButton key={i} action={a} />
        ))}
      </span>
    </li>
  );
}

interface BoardProps {
  board: TrackBoard;
  view: NowView;
  isOpen: (place: Place) => boolean;
  onOpen: (place: Place) => void;
}

function Board({ board, view, isOpen, onOpen }: BoardProps) {
  const { nameOf } = useTrackNames();
  const now = Date.parse(view.at);
  return (
    <article className="now-board" aria-label={`Track ${board.ref}`}>
      <header className="now-board-head">
        <a href={board.url} title={`${board.ref} ${board.title}`} target="_blank" rel="noreferrer">
          <strong>{nameOf(board.ref)}</strong>
        </a>
        {board.paused && <Badge>paused</Badge>}
        {!board.fresh && board.error === undefined && <Badge tone="bad">rate limited; last good copy</Badge>}
        {board.error !== undefined && <Badge tone="bad">{board.error}</Badge>}
        <Manager board={board} sessions={view.sessions} now={now} />
      </header>
      <div className="now-columns">
        {TICKET_STATUSES.map((status) => {
          const cards = board.columns[status];
          const shown = shownCards(status, cards);
          return (
            <section key={status} className={`now-column now-column-${status}`} aria-label={`${status}, ${cards.length}`}>
              <h3>
                {status} <span className="now-count">{cards.length}</span>
              </h3>
              {shown.map((card) => {
                const place = { card, status, board };
                return <Ticket key={card.ref} place={place} entry={entryFor(view.needsYou, card.ref)} now={now} chosen={isOpen(place)} onOpen={() => onOpen(place)} />;
              })}
              {cards.length > shown.length && (
                <p className="muted small">
                  <a href={board.url} target="_blank" rel="noreferrer">
                    and {cards.length - shown.length} more
                  </a>
                </p>
              )}
            </section>
          );
        })}
      </div>
    </article>
  );
}

/** A ticket's card: its title and its state, which open it beside the board. */
function Ticket({ place, entry, now, chosen, onOpen }: { place: Place; entry: NeedItem | undefined; now: number; chosen: boolean; onOpen: () => void }) {
  const { card } = place;
  return (
    <button type="button" className={entry === undefined ? "now-ticket" : "now-ticket now-ticket-needs"} title={card.ref} aria-pressed={chosen} onClick={onOpen}>
      <span className="now-ticket-title">{card.title}</span>{" "}
      <span className="now-ticket-state">
        {entry !== undefined && "Needs you: "}
        {card.urgent && "Prioritized, "}
        {ticketState(place, now)}
      </span>
    </button>
  );
}
