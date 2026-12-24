import { type RefObject, useId, useLayoutEffect, useRef } from "react";
import type { NeedItem, NowView, SessionRow, ShippedView, TrackBoard } from "../../../src/web/shared";
import { useActions } from "../action-dialog";
import { ago, api } from "../api";
import { EmptyState, ErrorState, ListDetail, LoadingState } from "../components";
import { FocusKeeper } from "../focus-keeper";
import { useNarrow } from "../narrow";
import { nameAmong } from "../track-choices";
import { useTrackNames } from "../track-names";
import { usePoll } from "../usePoll";
import { AddTrack } from "./now/AddTrack";
import { Jobs } from "./now/Jobs";
import { useOpenTicket } from "./now/open-ticket";
import { PhoneBoard } from "./now/PhoneBoard";
import { type CardsProps, type Part, StageCards, useExpandedStages } from "./now/StageCards";
import { lastMerged, stagesOf, trusted, unknownStages } from "./now/stages";
import { TicketPanel } from "./now/TicketPanel";
import { TrackOptions } from "./now/TrackOptions";
import { Unread } from "./now/Unread";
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

const keepsInList = (at: Element) => at.closest("[data-stage], .now-board .k-menu-root, .now-picker, .now-aside, .now-tools") !== null;

/**
 * Where the focus goes from a control of the list that is gone. From a stage's: another button of its stage, else the
 * page's heading. From any other: a phone's track picker, else the heading.
 */
function targetInList(lost: Element, heading: HTMLElement | null): HTMLElement | null {
  // Something else has taken it: the open ticket, or the item that ListDetail chose.
  if (document.activeElement !== null && document.activeElement !== document.body) return null;
  const { stage, part } = lost instanceof HTMLElement ? lost.dataset : {};
  if (stage === undefined) return document.querySelector<HTMLElement>(".now-picker select") ?? heading;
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

export function Now() {
  // GitHub's labels and the setup checks send no event, so the board is also read every 30 seconds while the tab shows;
  // the server reads a track from GitHub at most once a minute and runs the checks at most every five.
  // `trusted` runs here, once per answer, so that the view stays the same object between renders.
  const polled = usePoll(async () => trusted(await api<NowView>("/api/now")), 30_000, { always: true });
  const shipped = usePoll(() => api<ShippedView>("/api/shipped"), 60_000, { on: ["merged", "ticket-closed"] });
  const data = polled.data;
  // The dialog's host renders its users again as the dialog closes, which FocusKeeper waits for.
  useActions();
  const names = useTrackNames();
  const narrow = useNarrow();
  const { opened, unknown, isOpen, open, close } = useOpenTicket(data);
  const expanded = useExpandedStages();
  const heading = useRef<HTMLHeadingElement>(null);
  useHeadingOnClose(heading, opened !== undefined);

  const tracks = data?.tracks ?? [];
  const refs = tracks.map((t) => t.ref);
  const nameOn = (ref: string) => nameAmong(ref, refs, names);
  const sessions = data?.sessionsError === undefined ? data?.sessions : undefined;
  const merges = shipped.error === undefined ? shipped.data : undefined;
  const headed = tracks.find((t) => !unknownStages(t));
  return (
    <section className={opened === undefined ? "view now" : "view now now-open"}>
      <div className="view-head">
        <h1 ref={heading} tabIndex={-1}>
          Board
        </h1>
        <div className="head-tools now-tools">
          {data !== undefined && <span className="muted">Updated {ago(data.at)}</span>}
          {!narrow && (
            <>
              <Jobs />
              <AddTrack />
            </>
          )}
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
              narrow ? (
                <PhoneBoard view={data} sessions={sessions} shipped={merges} nameOn={nameOn} expanded={expanded} isOpen={isOpen} onOpen={open} />
              ) : (
                <div className="now-tracks">
                  {data.sessionsError !== undefined && <ErrorState title="Could not list sessions" message={data.sessionsError} />}
                  {tracks.length === 0 && <EmptyState title="No tracks yet. Add a parent issue to run it as a track." />}
                  {tracks.map((t) => (
                    <Track
                      key={t.ref}
                      board={t}
                      name={nameOn(t.ref)}
                      needsYou={data.needsYou}
                      sessions={sessions}
                      now={Date.parse(data.at)}
                      merged={lastMerged(merges, t.ref)}
                      headed={t === headed}
                      expanded={expanded}
                      isOpen={isOpen}
                      onOpen={open}
                    />
                  ))}
                </div>
              )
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
            return (
              <section key={stage.id} className="now-stage" aria-label={`${stage.name}, ${name}`}>
                <h3>{stage.name}</h3>
                <StageCards id={key} stage={stage} expanded={expanded.of(key)} onChange={(next) => expanded.set(key, next)} merged={stage.id === "shipped" ? merged : undefined} {...cards} />
              </section>
            );
          })}
        </div>
      )}
    </article>
  );
}
