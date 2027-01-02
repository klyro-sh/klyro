import { type ReactNode, type RefObject, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { type Found, type FoundStage, type FoundTrack, findStages, findTracks, foundText, placed, wordsOf } from "./now/search";
import { SearchField } from "./now/SearchField";
import { type CardsProps, FoundCards, type Paging, type Part, StageCards, useExpandedStages } from "./now/StageCards";
import { lastMerged, stagesOf, trusted, unknownStages } from "./now/stages";
import { TicketPanel } from "./now/TicketPanel";
import { TrackOptions } from "./now/TrackOptions";
import { TriageBlock } from "./now/Triage";
import { Unread } from "./now/Unread";
import "./now/now.css";

const OPEN_CARD = '.now-ticket[aria-pressed="true"]';

/** The open item's Back where it shows, on a phone, and its Close elsewhere. */
function closer(): HTMLElement | null {
  const back = document.querySelector<HTMLElement>(".k-list-detail-item .k-list-detail-back");
  return back !== null && getComputedStyle(back).display !== "none" ? back : document.querySelector<HTMLElement>(".k-list-detail-item .k-side-panel-close");
}

const keepsFocus = (at: Element) => at.closest(`.k-list-detail-item, ${OPEN_CARD}`) !== null;
/** An open card that moved to another stage hands the focus to its new one; one that a search no longer finds, to the search field. */
function focusTarget(lost: Element, search: HTMLElement | null): HTMLElement | null {
  if (lost.closest(".now-ticket") === null) return closer();
  return document.querySelector<HTMLElement>(OPEN_CARD) ?? search ?? closer();
}

const keepsInList = (at: Element) => at.closest("[data-stage], .now-board .k-menu-root, .now-triage, .now-picker, .now-aside, .now-tools, .now-jobs, .now-search") !== null;
/** What hands the focus to the search field during a search: a card, "N more" and "Clear the search". */
const FOUND = ".now-ticket, [data-stage], .now-clear";

/**
 * Where the focus goes from a control of the list that is gone. `search` is the search field while there is a search,
 * else null: what the search found hands the focus to it. From a stage's: another button of its stage, else the page's
 * heading. From any other: a phone's track picker, else the heading.
 */
function targetInList(lost: Element, heading: HTMLElement | null, search: HTMLElement | null): HTMLElement | null {
  // Something else has taken it: the open ticket, or the item that ListDetail chose.
  if (document.activeElement !== null && document.activeElement !== document.body) return null;
  if (search !== null && lost.closest(FOUND) !== null) return search;
  const { stage, part } = lost instanceof HTMLElement ? lost.dataset : {};
  if (stage === undefined) return document.querySelector<HTMLElement>(".now-picker .k-select") ?? heading;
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
  const [typed, setTyped] = useState("");
  /** How often "N more" was pressed for this text, by stage. */
  const [pressed, setPressed] = useState<ReadonlyMap<string, number>>(new Map());
  const field = useRef<HTMLInputElement>(null);

  const tracks = data?.tracks ?? [];
  const refs = tracks.map((t) => t.ref);
  const nameOn = (ref: string) => nameAmong(ref, refs, names);
  const sessions = data?.sessionsError === undefined ? data?.sessions : undefined;
  const merges = shipped.error === undefined ? shipped.data : undefined;

  const canSearch = tracks.length > 0 || (data?.triage?.pulls.length ?? 0) > 0;
  // Kept between renders: only an answer, the text, the width or a track's name changes it. Undefined without a search.
  const found = useMemo((): { readonly wide?: Found<FoundTrack>; readonly phone?: Found<FoundStage> } | undefined => {
    const words = wordsOf(typed);
    if (data === undefined || !canSearch || words.length === 0) return undefined;
    const all = data.tracks.map((t) => t.ref);
    const name = (ref: string) => nameAmong(ref, all, names);
    return narrow ? { phone: findStages(data, words, name) } : { wide: findTracks(data, words, name) };
  }, [data, canSearch, typed, narrow, names]);
  const { wide, phone } = found ?? {};
  const count = (wide ?? phone)?.count;
  const paging: Paging = { of: (key) => pressed.get(key) ?? 0, more: (key) => setPressed((now) => new Map(now).set(key, (now.get(key) ?? 0) + 1)) };
  /** Where the focus goes from what a search found; null without one. */
  const searchField = () => (found === undefined ? null : field.current);
  const row = (board: TrackBoard, matches?: FoundTrack) => (
    <Track
      key={board.ref}
      board={board}
      name={nameOn(board.ref)}
      needsYou={data?.needsYou ?? []}
      sessions={sessions}
      now={Date.parse(data?.at ?? "")}
      merged={lastMerged(merges, board.ref)}
      expanded={expanded}
      found={matches}
      paging={paging}
      isOpen={isOpen}
      onOpen={open}
    />
  );
  return (
    <section className={opened === undefined ? "view now" : "view now now-open"}>
      <div className="view-head">
        <h1 ref={heading} tabIndex={-1}>
          Board
        </h1>
        <div className="head-tools now-tools">
          {data !== undefined && <span className="muted">Updated {ago(data.at)}</span>}
          {!narrow && <AddTrack />}
        </div>
      </div>
      {!narrow && <Jobs jobs={data?.jobs} />}
      {polled.error !== undefined && <ErrorState title="Could not load" message={polled.error} onRetry={polled.reload} />}
      <p className="muted now-said" role="status">
        {unknown && (tracks.some((t) => t.error !== undefined) ? "Klyro could not read every track, so it cannot find that ticket now." : "That ticket is on no track here.")}
      </p>
      {data === undefined && polled.error === undefined && <LoadingState />}
      {data !== undefined && (
        <FocusKeeper keeps={(at) => keepsInList(at) || (found !== undefined && at.closest(FOUND) !== null)} target={(lost) => targetInList(lost, heading.current, searchField())}>
          <ListDetail
            shape="panel"
            listLabel="Board"
            list={
              <>
                {canSearch && (
                  <SearchField
                    field={field}
                    text={typed}
                    onChange={(text) => {
                      setTyped(text);
                      setPressed(new Map());
                    }}
                    said={count === undefined ? undefined : foundText(count, data)}
                    nothing={count === 0}
                    shown={!narrow || opened === undefined}
                  />
                )}
                {narrow ? (
                  <PhoneBoard view={data} sessions={sessions} shipped={merges} nameOn={nameOn} expanded={expanded} found={phone} paging={paging} isOpen={isOpen} onOpen={open} />
                ) : (
                  <div className="now-tracks">
                    {data.sessionsError !== undefined && <ErrorState title="Could not list sessions" message={data.sessionsError} />}
                    {tracks.length === 0 && wide === undefined && <EmptyState title="No tracks yet. Add a parent issue to run it as a track." />}
                    {wide === undefined
                      ? [...tracks.map((t) => row(t)), <TriageBlock key="triage" triage={data.triage} />]
                      : placed(wide.groups.map((track) => row(track.board, track)), <TriageBlock key="triage" triage={data.triage} shown={wide.pulls} />, wide)}
                  </div>
                )}
              </>
            }
            detail={
              opened !== undefined && (
                <FocusKeeper keeps={keepsFocus} target={(lost) => focusTarget(lost, searchField())}>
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
  readonly expanded: ReturnType<typeof useExpandedStages>;
  /** Its matches during a search. */
  readonly found: FoundTrack | undefined;
  readonly paging: Paging;
}

/** One track, a block of its own: its name, its manager and options, and its tickets in four stages. */
function Track({ board, name, needsYou, sessions, merged, expanded, found, paging, ...cards }: TrackProps) {
  const id = useId();
  return (
    <article className="now-board track-block" aria-labelledby={id}>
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
          {found === undefined
            ? stagesOf(board, needsYou).map((stage) => {
                const key = `${board.ref} ${stage.id}`;
                return (
                  <TrackStage key={stage.id} stage={stage} track={name}>
                    <StageCards id={key} stage={stage} expanded={expanded.of(key)} onChange={(next) => expanded.set(key, next)} merged={stage.id === "shipped" ? merged : undefined} {...cards} />
                  </TrackStage>
                );
              })
            : found.stages.map((stage) => {
                const key = `${board.ref} ${stage.id}`;
                return (
                  <TrackStage key={stage.id} stage={stage} track={name}>
                    <FoundCards id={key} found={stage.cards} presses={paging.of(key)} onMore={() => paging.more(key)} {...cards} />
                  </TrackStage>
                );
              })}
        </div>
      )}
    </article>
  );
}

function TrackStage({ stage, track, children }: { readonly stage: { readonly name: string }; readonly track: string; readonly children: ReactNode }) {
  return (
    <section className="now-stage" aria-label={`${stage.name}, ${track}`}>
      <h3>{stage.name}</h3>
      {children}
    </section>
  );
}
