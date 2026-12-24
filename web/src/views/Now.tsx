import { type RefObject, useId, useLayoutEffect, useRef, useState } from "react";
import type { NeedItem, NowView, SessionRow, ShippedView, TrackBoard } from "../../../src/web/shared";
import { useActions } from "../action-dialog";
import { ago, api } from "../api";
import { Button, EmptyState, ErrorState, ListDetail, LoadingState } from "../components";
import { FocusKeeper } from "../focus-keeper";
import { useTrackNames } from "../track-names";
import { usePoll } from "../usePoll";
import { AddTrack } from "./now/AddTrack";
import { Jobs } from "./now/Jobs";
import { useOpenTicket } from "./now/open-ticket";
import { lastMerged, NEXT_SHOWN, shownAfter, type Stage, type StageCard, stagesOf, trusted, unknownStages } from "./now/stages";
import { type Place, sameRef, ticketState } from "./now/ticket-state";
import { TicketPanel } from "./now/TicketPanel";
import { TrackOptions } from "./now/TrackOptions";
import "./now/now.css";

const OPEN_CARD = '.now-ticket[aria-pressed="true"]';

/** The open item's Back where it shows, on a phone, and its Close elsewhere. */
function closer(): HTMLElement | null {
  const back = document.querySelector<HTMLElement>(".k-list-detail-item .k-list-detail-back");
  return back !== null && getComputedStyle(back).display !== "none" ? back : document.querySelector<HTMLElement>(".k-list-detail-item .k-side-panel-close");
}

const keepsFocus = (at: Element) => at.closest(`.k-list-detail-item, ${OPEN_CARD}`) !== null;
/** An open card that moved to another stage hands the focus to its new one. */
const focusTarget = (lost: Element) => (lost.closest(".now-ticket") === null ? null : document.querySelector<HTMLElement>(OPEN_CARD)) ?? closer();

/** A stage's button that a new answer or a press can take away, by what it does. */
type Part = "more" | "fewer" | "count" | "more-counted";

const keepsInList = (at: Element) => at.closest("[data-stage], .now-board .k-menu-root") !== null;

/** Where the focus goes from a control of the list that is gone: another button of its stage, else the page's heading. */
function targetInList(lost: Element, heading: HTMLElement | null): HTMLElement | null {
  // Something else has taken it: the open ticket, or the item that ListDetail chose.
  if (document.activeElement !== null && document.activeElement !== document.body) return null;
  const { stage, part } = lost instanceof HTMLElement ? lost.dataset : {};
  if (stage === undefined) return heading;
  const left = [...document.querySelectorAll<HTMLElement>("[data-stage]")].filter((b) => b.dataset.stage === stage);
  const order: readonly Part[] = part === "more-counted" ? ["count", "fewer", "more"] : ["fewer", "more", "count"];
  return order.map((wanted) => left.find((b) => b.dataset.part === wanted)).find((b) => b !== undefined) ?? heading;
}

/**
 * Gives the page's heading the focus as a ticket closes whose card no stage shows, or whose list has no button.
 * ListDetail falls back on the first button of its list, which can be a track's options. This runs after ListDetail's
 * own effect, as its parent's.
 */
function useHeadingOnClose(heading: RefObject<HTMLHeadingElement | null>, open: boolean) {
  const wasOpen = useRef(false);
  const card = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const list = document.querySelector(".now .k-list-detail-list");
    const closed = wasOpen.current && !open;
    wasOpen.current = open;
    if (open) card.current = list?.querySelector(OPEN_CARD) ?? null;
    if (!closed || card.current?.isConnected === true) return;
    const { activeElement } = document;
    if (activeElement === (list?.querySelector("button") ?? document.body)) heading.current?.focus();
  });
}

/** How far the owner expanded one stage. */
interface Expanded {
  /** How often "N more" was pressed. */
  readonly presses: number;
  /** How many times 20 cards show under the count; 0 while it is closed. */
  readonly countPages: number;
}
const COLLAPSED: Expanded = { presses: 0, countPages: 0 };

/** What is expanded, by track and stage. The page holds it, so that it outlives each answer and every press draws the page again. */
function useExpandedStages() {
  const [expanded, setExpanded] = useState<ReadonlyMap<string, Expanded>>(new Map());
  return {
    of: (key: string) => expanded.get(key) ?? COLLAPSED,
    set: (key: string, next: Partial<Expanded>) => setExpanded((now) => new Map(now).set(key, { ...(now.get(key) ?? COLLAPSED), ...next })),
  };
}

export function Now() {
  // GitHub's labels and the setup checks send no event, so the board is also read every 30 seconds while the tab shows;
  // the server reads a track from GitHub at most once a minute and runs the checks at most every five.
  // `trusted` runs here, once per answer, so that the view stays the same object between renders.
  const polled = usePoll(async () => trusted(await api<NowView>("/api/now")), 30_000, { always: true });
  const shipped = usePoll(() => api<ShippedView>("/api/shipped"), 60_000, { on: ["merged", "ticket-closed"] });
  const data = polled.data;
  // The dialog's host renders its users again as the dialog closes, which FocusKeeper waits for.
  useActions();
  const { nameOf, withRef } = useTrackNames();
  const { opened, unknown, isOpen, open, close } = useOpenTicket(data);
  const expanded = useExpandedStages();
  const heading = useRef<HTMLHeadingElement>(null);
  useHeadingOnClose(heading, opened !== undefined);

  const tracks = data?.tracks ?? [];
  const nameOn = (ref: string) => (tracks.some((t) => !sameRef(t.ref, ref) && nameOf(t.ref).toLowerCase() === nameOf(ref).toLowerCase()) ? withRef(ref) : nameOf(ref));
  const headed = tracks.find((t) => !unknownStages(t));
  return (
    <section className={opened === undefined ? "view now" : "view now now-open"}>
      <div className="view-head">
        <h1 ref={heading} tabIndex={-1}>
          Board
        </h1>
        <div className="head-tools now-tools">
          {data !== undefined && <span className="muted">Updated {ago(data.at)}</span>}
          <Jobs />
          <AddTrack />
        </div>
      </div>
      {polled.error !== undefined && <ErrorState title="Could not load" message={polled.error} onRetry={polled.reload} />}
      <p className="muted now-said" role="status">
        {unknown && (tracks.some((t) => t.error !== undefined) ? "Klyro could not read every track, so it cannot find that ticket now." : "That ticket is on no track here.")}
      </p>
      {data === undefined && polled.error === undefined && <LoadingState />}
      {data !== undefined && (
        <FocusKeeper keeps={keepsInList} target={(lost) => targetInList(lost, heading.current)}>
          <ListDetail
            shape="panel"
            listLabel="Board"
            list={
              <div className="now-tracks">
                {data.sessionsError !== undefined && <ErrorState title="Could not list sessions" message={data.sessionsError} />}
                {tracks.length === 0 && <EmptyState title="No tracks yet. Add a parent issue to run it as a track." />}
                {tracks.map((t) => (
                  <Track
                    key={t.ref}
                    board={t}
                    name={nameOn(t.ref)}
                    needsYou={data.needsYou}
                    sessions={data.sessionsError === undefined ? data.sessions : undefined}
                    now={Date.parse(data.at)}
                    merged={shipped.error === undefined ? lastMerged(shipped.data, t.ref) : undefined}
                    headed={t === headed}
                    expanded={expanded}
                    isOpen={isOpen}
                    onOpen={open}
                  />
                ))}
              </div>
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
        </FocusKeeper>
      )}
    </section>
  );
}

interface CardsProps {
  /** When the answer was made, in ms. */
  readonly now: number;
  readonly isOpen: (place: Place) => boolean;
  readonly onOpen: (place: Place) => void;
}

interface TrackProps extends CardsProps {
  readonly board: TrackBoard;
  readonly name: string;
  readonly needsYou: readonly NeedItem[];
  /** Undefined while Klyro could not list them. */
  readonly sessions: readonly SessionRow[] | undefined;
  /** When it last merged something, where Klyro knows. */
  readonly merged: string | undefined;
  /** The first row with stages, whose headings stand above the columns. */
  readonly headed: boolean;
  readonly expanded: ReturnType<typeof useExpandedStages>;
}

/** One track: its name, its manager and options, and its tickets in four stages. */
function Track({ board, name, needsYou, sessions, merged, headed, expanded, ...cards }: TrackProps) {
  const id = useId();
  return (
    <article className={headed ? "now-board now-board-headed" : "now-board"} aria-labelledby={id}>
      <header className="now-track">
        <h2 id={id}>
          <a href={board.url} title={`${board.ref} ${board.title}`} target="_blank" rel="noreferrer">
            {name}
          </a>
        </h2>
        <Unread board={board} />
        {board.paused && <p className="muted">Paused</p>}
        <TrackOptions board={board} name={name} sessions={sessions} now={cards.now} />
      </header>
      {!unknownStages(board) && (
        <div className="now-stages">
          {stagesOf(board, needsYou).map((stage) => {
            const key = `${board.ref} ${stage.id}`;
            return <StageCards key={stage.id} id={key} stage={stage} track={name} expanded={expanded.of(key)} onChange={(next) => expanded.set(key, next)} merged={stage.id === "shipped" ? merged : undefined} {...cards} />;
          })}
        </div>
      )}
    </article>
  );
}

/** What Klyro could not read of a track, and how old what it shows is. */
function Unread({ board: { error, fresh, fetchedAt } }: { board: TrackBoard }) {
  if (error === undefined && fresh) return null;
  return (
    <div className="now-unread">
      <p>{error === undefined ? "GitHub's limit is reached." : `Could not read this track: ${error}`}</p>
      {fetchedAt !== undefined && <p>This is from {ago(fetchedAt)}.</p>}
    </div>
  );
}

interface StageProps extends CardsProps {
  /** Names the track and the stage, for the focus. */
  readonly id: string;
  readonly stage: Stage;
  readonly track: string;
  readonly expanded: Expanded;
  readonly onChange: (next: Partial<Expanded>) => void;
  readonly merged: string | undefined;
}

function StageCards({ id, stage, track, expanded, onChange, merged, ...cards }: StageProps) {
  const listId = useId();
  const shown = shownAfter(stage, expanded.presses);
  const hidden = stage.cards.length - shown;
  // It is there only while it would hide something.
  const fewer = expanded.presses > 0 && stage.cards.length > shownAfter(stage, 0);
  const countShown = expanded.countPages * NEXT_SHOWN;
  const more = stage.counted.length - countShown;
  const part = (name: Part) => ({ "data-stage": id, "data-part": name });
  return (
    <section className="now-stage" aria-label={`${stage.name}, ${track}`}>
      <h3>{stage.name}</h3>
      <Tickets list={stage.cards.slice(0, shown)} {...cards} />
      {(hidden > 0 || fewer) && (
        <div className="now-more">
          {hidden > 0 && (
            <Button variant="text" {...part("more")} onClick={() => onChange({ presses: expanded.presses + 1 })}>
              {hidden} more
            </Button>
          )}
          {fewer && (
            <Button variant="text" {...part("fewer")} onClick={() => onChange({ presses: 0 })}>
              Show fewer
            </Button>
          )}
        </div>
      )}
      {stage.count !== undefined &&
        (stage.counted.length === 0 ? (
          <p className="now-count">{stage.count}</p>
        ) : (
          <Button variant="text" className="now-count" aria-expanded={expanded.countPages > 0} aria-controls={expanded.countPages > 0 ? listId : undefined} {...part("count")} onClick={() => onChange({ countPages: expanded.countPages > 0 ? 0 : 1 })}>
            {stage.count}
          </Button>
        ))}
      {stage.count !== undefined && merged !== undefined && <p className="muted small now-merged">Last merged {ago(merged)}</p>}
      {expanded.countPages > 0 && stage.counted.length > 0 && (
        <div id={listId} role="group" aria-label={stage.count}>
          <Tickets list={stage.counted.slice(0, countShown)} {...cards} />
          {more > 0 && (
            <Button variant="text" {...part("more-counted")} onClick={() => onChange({ countPages: expanded.countPages + 1 })}>
              {more} more
            </Button>
          )}
        </div>
      )}
      {stage.cards.length === 0 && stage.count === undefined && <p className="muted now-nothing">Nothing</p>}
    </section>
  );
}

function Tickets({ list, now, isOpen, onOpen }: CardsProps & { readonly list: readonly StageCard[] }) {
  return list.map(({ place, entry }) => <Ticket key={`${place.status} ${place.card.ref}`} place={place} entry={entry} now={now} chosen={isOpen(place)} onOpen={() => onOpen(place)} />);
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
