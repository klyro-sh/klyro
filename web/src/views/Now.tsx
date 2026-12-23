import { useEffect, useState } from "react";
import type { HealthItem, NeedItem, NeedParts, NowView, SessionRow, TicketCard, TrackBoard } from "../../../src/web/shared";
import { activityText, TICKET_STATUSES } from "../../../src/web/shared";
import { ActionButton } from "../action-button";
import { ago, api } from "../api";
import { Badge, type BadgeTone, EmptyState, ErrorState, LoadingState } from "../components";
import { tabTitle } from "../places";
import { RelatedBar } from "../related";
import { useTrackNames } from "../track-names";
import { usePoll } from "../usePoll";
import { AddTrack } from "./now/AddTrack";
import { Jobs } from "./now/Jobs";
import { Manager } from "./now/Manager";
import { prioritizedFirst, PriorityFlag } from "./now/priority";
import { TicketMenu } from "./now/TicketMenu";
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

export function Now() {
  // GitHub's labels and the setup checks send no event, so the board is also read every 30 seconds while the tab shows;
  // the server reads a track from GitHub at most once a minute and runs the checks at most every five.
  const polled = usePoll(() => api<NowView>("/api/now"), 30_000, { always: true });
  const data = polled.data;
  const waiting = data?.needsYou.length ?? 0;
  // The tab's title counts what needs the owner, so it shows from another tab.
  useEffect(() => {
    document.title = tabTitle("/board", waiting);
  }, [waiting]);
  return (
    <section className="view">
      <div className="view-head">
        <h1>Now</h1>
        <div className="head-tools">
          {data !== undefined && <span className="muted">Updated {ago(data.at)}</span>}
          <Jobs />
        </div>
      </div>
      {polled.error !== undefined && <ErrorState title="Could not load" message={polled.error} onRetry={polled.reload} />}
      {data === undefined && polled.error === undefined && <LoadingState />}
      {data !== undefined && (
        <>
          <section aria-labelledby="needs">
            <h2 id="needs">Needs you</h2>
            {data.needsYou.length === 0 ? <EmptyState title="Nothing needs you." /> : <ul className="now-needs">{data.needsYou.map((n, i) => <Need key={i} item={n} />)}</ul>}
          </section>

          <section aria-labelledby="tracks">
            <h2 id="tracks">Tracks</h2>
            {data.tracks.length === 0 && <EmptyState title="No tracks yet. Add a parent issue below to run it as a track." />}
            {data.tracks.map((t) => (
              <Board key={t.ref} board={t} sessions={data.sessions} now={Date.parse(data.at)} />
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
      )}
    </section>
  );
}

/** A compact summary: the failed checks, one line each. A manager's warning is its own "Needs you" item; a setup check's warning and its fixes are on the Health page. */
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

/** Where the short PR ref may point: an https URL (a new tab) or a Klyro route (this tab). Re-checks the server's link; undefined means plain text. */
export function needHref(link: string | undefined): { readonly href: string; readonly tab: boolean } | undefined {
  if (link === undefined || !/^[\x21-\x7e]+$/.test(link)) return undefined;
  if (link.startsWith("/")) {
    const second = link[1];
    return second !== "/" && second !== "\\" && !link.startsWith("/api/") ? { href: link, tab: false } : undefined;
  }
  try {
    return new URL(link).protocol === "https:" ? { href: link, tab: true } : undefined;
  } catch {
    return undefined;
  }
}

/** A laid-out clerk item: its header with only the short PR ref as a link, then its reason one sentence per line. */
function NeedBody({ parts: p, link }: { parts: NeedParts; link: string | undefined }) {
  const t = needHref(link);
  const ref =
    t === undefined ? (
      <span>{p.ref}</span>
    ) : t.tab ? (
      <a href={t.href} target="_blank" rel="noopener noreferrer">
        {p.ref}
      </a>
    ) : (
      <a href={t.href}>{p.ref}</a>
    );
  return (
    <div className="now-need-body">
      <p className="now-need-head">
        {p.before}
        {ref}
        {p.after}
      </p>
      <ul className="now-need-reason">
        {p.reason.map((r, i) => (
          <li key={i}>{r}</li>
        ))}
      </ul>
    </div>
  );
}

function Need({ item }: { item: NeedItem }) {
  const external = item.link !== undefined && !item.link.startsWith("/");
  return (
    <li className={`now-need now-need-${item.kind}`}>
      {item.parts !== undefined ? (
        <NeedBody parts={item.parts} link={item.link} />
      ) : item.link !== undefined ? (
        <a href={item.link} {...(external ? { target: "_blank", rel: "noreferrer" } : {})}>
          {item.text}
        </a>
      ) : (
        <span>{item.text}</span>
      )}
      {item.actions !== undefined && item.actions.length > 0 && (
        <span className="now-need-actions">
          {item.actions.map((a, i) => (
            <ActionButton key={i} action={a} />
          ))}
        </span>
      )}
      {/* The terminal's way to it, to copy, beside the buttons (a trust prompt is never a dead end). */}
      {item.command !== undefined && <code className="command">{item.command}</code>}
      <RelatedBar links={item.related} label="Related" className="now-need-related" />
    </li>
  );
}

/** A ticket card's flag: a badge that wraps inside the card. */
function Flag({ tone, children }: { tone: BadgeTone; children: string }) {
  return (
    <Badge tone={tone} className={`now-flag`}>
      {children}
    </Badge>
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

function Board({ board, sessions, now }: { board: TrackBoard; sessions: readonly SessionRow[]; now: number }) {
  const { nameOf } = useTrackNames();
  return (
    <article className="now-board" aria-label={`Track ${board.ref}`}>
      <header className="now-board-head">
        <a href={board.url} title={`${board.ref} ${board.title}`} target="_blank" rel="noreferrer">
          <strong>{nameOf(board.ref)}</strong>
        </a>
        {board.paused && <Badge>paused</Badge>}
        {!board.fresh && board.error === undefined && <Badge tone="bad">rate limited; last good copy</Badge>}
        {board.error !== undefined && <Badge tone="bad">{board.error}</Badge>}
        <Manager board={board} sessions={sessions} now={now} />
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
              {shown.map((c) => (
                <div key={c.ref} className="now-ticket">
                  <a className="now-ticket-link" href={c.url} target="_blank" rel="noreferrer">
                    <span className="now-ticket-ref">{c.ref.replace(/^.*#/, "#")}</span> {c.title}
                    {(c.urgent || c.blocked || c.askBeforeMerge || c.problem !== undefined || c.activity !== undefined || c.heldReason !== undefined) && (
                      <span className="now-ticket-flags">
                        <PriorityFlag card={c} />
                        {c.activity !== undefined && <Flag tone={stuck(c) ? "warn" : "accent"}>{activityText(c.activity, now)}</Flag>}
                        {c.blocked && <Flag tone="accent">blocked</Flag>}
                        {c.askBeforeMerge && <Flag tone="accent">asks before merge</Flag>}
                        {c.problem !== undefined && <Flag tone="warn">{c.problem}</Flag>}
                        {c.heldReason !== undefined && <Flag tone="accent">{c.heldReason}</Flag>}
                      </span>
                    )}
                  </a>
                  <TicketMenu card={c} status={status} board={board} />
                  <RelatedBar links={c.related} label={`Related to ${c.ref}`} className="now-ticket-related" />
                </div>
              ))}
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
