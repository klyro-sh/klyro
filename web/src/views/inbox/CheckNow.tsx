import { Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { shortRef } from "../../../../src/refs";
import type { NeedItem, SummaryGroup, SummaryLink, SummarySlow, SummaryTicket, SummaryTrack, SummaryView } from "../../../../src/web/shared";
import { ago, api } from "../../api";
import { Button, Dialog, ErrorState, ListRow, LoadingState } from "../../components";
import { linkTarget } from "../../link-target";
import { useTrackNames } from "../../track-names";
import { released } from "../../usePoll";
import { useAllPages } from "./all-pages";
import { type Item, metaOf, withId } from "./items";

/** How many tickets a group shows, and how many blockers a ticket. */
const TICKETS_MAX = 5;
const BLOCKERS_MAX = 3;

export interface CheckNowProps {
  /** Opens an item of the summary in the Inbox, once the dialog is closed. */
  readonly onOpen: (item: Item) => void;
}

/** The button that shows how work is going, and its dialog. Nothing is read before it is pressed. */
export function CheckNow({ onOpen }: CheckNowProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="secondary"
        onClick={(e) => {
          // Safari does not focus a clicked button, and the dialog gives the focus back to what had it.
          e.currentTarget.focus();
          setOpen(true);
        }}
      >
        Check now
      </Button>
      {/* On the body: on a phone an open item hides the page's head, and a dialog in it would go too. */}
      {open &&
        createPortal(
          <SummaryDialog
            onClose={() => setOpen(false)}
            onOpen={(item) => {
              setOpen(false);
              onOpen(item);
            }}
          />,
          document.body,
        )}
    </>
  );
}

async function readSummary(signal: AbortSignal): Promise<SummaryView> {
  const view = await api<SummaryView>("/api/now/summary", undefined, signal);
  // `api` gives {} for a success that is not Klyro's, and that must not read as "nothing needs you".
  if (![view.needsYou, view.slow, view.tracks].every(Array.isArray)) throw new Error("The answer was not Klyro's.");
  return view;
}

/** Reads the summary once, and again on `read`. Not a poll, which waits while a dialog is open. */
function useSummary() {
  const [summary, setSummary] = useState<SummaryView>();
  const [error, setError] = useState<string>();
  const [reading, setReading] = useState(true);
  // The request on its way. A ref, so that a second press before React renders again finds it.
  const request = useRef<AbortController>(undefined);

  const read = useCallback(async () => {
    if (request.current !== undefined) return;
    const own = new AbortController();
    request.current = own;
    setReading(true);
    setError(undefined);
    try {
      const view = await readSummary(own.signal);
      if (!own.signal.aborted) setSummary(view);
    } catch (e) {
      if (!own.signal.aborted) setError((e as Error).message);
    }
    if (own.signal.aborted) return;
    request.current = undefined;
    setReading(false);
  }, []);

  useEffect(() => {
    void read();
    return () => {
      request.current?.abort();
      request.current = undefined;
    };
  }, [read]);

  return { summary, error, reading, read };
}

function SummaryDialog({ onClose, onOpen }: { onClose: () => void; onOpen: (item: Item) => void }) {
  const { summary, error, reading, read } = useSummary();
  const again = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);

  // The dialog leaves the page without a `close` event, and the views put off their reads while it was open.
  useEffect(() => () => released(), []);

  // A button that is gone or disabled loses the focus, and the keys with it.
  useEffect(() => {
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    (again.current?.disabled === false ? again : close).current?.focus();
  }, [summary, error, reading]);

  return (
    <Dialog
      open
      title="How work is going"
      onClose={onClose}
      className="inbox-now"
      actions={
        <>
          {summary !== undefined && (
            <Button ref={again} variant="secondary" disabled={reading} onClick={() => void read()}>
              Check again
            </Button>
          )}
          <Button ref={close} onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      {error !== undefined && <ErrorState title="Could not read how work is going" message={error} onRetry={() => void read()} />}
      {summary === undefined ? reading && <LoadingState /> : <Summary summary={summary} onOpen={onOpen} />}
    </Dialog>
  );
}

/** Every text of it is text: titles, names and errors can hold what other people wrote. */
function Summary({ summary, onOpen }: { summary: SummaryView; onOpen: (item: Item) => void }) {
  const { nameOf } = useTrackNames();
  const { at, slow, slowMore, slowUnread, sessionsError, tracks } = summary;
  const needs = askedOnce(summary.needsYou).map(withId);
  return (
    <>
      <p className="muted">As of {ago(at)}</p>
      <Part title="Needs you" empty="Nothing needs you.">
        {needs.map((item) => (
          <li key={item.id}>
            <ListRow title={item.title ?? item.text} meta={metaOf(item, nameOf)} chosen={false} onClick={() => onOpen(item)} />
          </li>
        ))}
      </Part>
      <Part title="What slows work down" empty={slowUnread === true ? "What slows work down could not be read." : "Nothing is known to slow work down."}>
        {slow.map((signal, i) => (
          <Slow key={i} signal={signal} />
        ))}
        {slowMore > 0 && <li>and {slowMore} more</li>}
      </Part>
      {sessionsError !== undefined && <p>What the workers do could not be read: {sessionsError}</p>}
      <Part title="Tracks" empty="No tracks yet." className="inbox-now-tracks">
        {tracks.map((track) => (
          <Track key={track.ref} track={track} />
        ))}
      </Part>
    </>
  );
}

/** The items without those that ask what a listed decision asks. */
function askedOnce(items: readonly NeedItem[]): readonly NeedItem[] {
  const listed = new Set(items.flatMap(({ kind, id }) => (kind === "decision" && id !== undefined ? [id] : [])));
  return items.filter(({ kind, decision }) => kind === "decision" || decision === undefined || !listed.has(decision));
}

/** A heading with its rows, or with one sentence when there is none. */
function Part({ title, empty, className, children }: { title: string; empty: string; className?: string; children: ReactNode }) {
  const none = [children].flat(2).every((child) => child === false);
  return (
    <section aria-label={title}>
      <h3>{title}</h3>
      {none ? <p>{empty}</p> : <ul className={className}>{children}</ul>}
    </section>
  );
}

function Slow({ signal: { text, pr, ticket } }: { signal: SummarySlow }) {
  return (
    <li>
      {text}
      {pr !== undefined && (
        <>
          {" "}
          PR <PullLink link={pr} />
        </>
      )}
      {ticket !== undefined && (
        <>
          {pr !== undefined && ","} ticket <TicketLink link={ticket} />
        </>
      )}
    </li>
  );
}

function Track({ track: { ref, name, url, paused, fresh, fetchedAt, error, groups } }: { track: SummaryTrack }) {
  const about = [
    ...(paused ? ["Paused"] : []),
    ...(!fresh && error === undefined && fetchedAt !== undefined ? [`as of ${ago(fetchedAt)}`] : []),
    ...(groups.length === 0 && error === undefined ? ["Nothing open"] : []),
  ].join(", ");
  return (
    <li>
      <p className="inbox-now-track">
        <CheckedLink to={url} title={ref}>
          {name}
        </CheckedLink>
        {about !== "" && <span className="muted"> {about}</span>}
      </p>
      {error !== undefined && <p>Could not be read: {error}</p>}
      {groups.length > 0 && (
        <ul className="inbox-now-groups">
          {groups.map((group) => (
            <Group key={group.id} group={group} />
          ))}
        </ul>
      )}
    </li>
  );
}

function Group({ group: { id, text, tickets } }: { group: SummaryGroup }) {
  const more = tickets.length - TICKETS_MAX;
  return (
    <li data-group={id}>
      {text}:{" "}
      {tickets.slice(0, TICKETS_MAX).map((ticket, i) => (
        <Fragment key={ticket.ref}>
          {i > 0 && ", "}
          <Ticket ticket={ticket} />
        </Fragment>
      ))}
      {more > 0 && ` and ${more} more`}
    </li>
  );
}

/** "klyro#5 (PR klyro#9) for klyro#3 and klyro#4": a comma between the blockers would read as the next ticket. */
function Ticket({ ticket }: { ticket: SummaryTicket }) {
  const { pr, waitsFor } = ticket;
  return (
    <>
      <TicketLink link={ticket} />
      {pr !== undefined && (
        <>
          {" "}
          (PR <PullLink link={pr} />)
        </>
      )}
      {waitsFor !== undefined && <Blockers waitsFor={waitsFor} />}
    </>
  );
}

function Blockers({ waitsFor: { open, unread } }: { waitsFor: NonNullable<SummaryTicket["waitsFor"]> }) {
  const more = open.length - BLOCKERS_MAX;
  return (
    <>
      {" "}
      for{" "}
      {open.slice(0, BLOCKERS_MAX).map((blocker, i) => (
        <Fragment key={blocker.ref}>
          {i > 0 && " and "}
          <TicketLink link={blocker} />
        </Fragment>
      ))}
      {more > 0 && ` and ${more} more`}
      {unread > 0 && `${open.length > 0 ? " and " : ""}${unread} that Klyro cannot read`}
    </>
  );
}

/** A ticket, on the Board where this listener serves it, else on its own page. */
function TicketLink({ link: { ref, url } }: { link: SummaryLink }) {
  const all = useAllPages();
  return (
    <CheckedLink to={all ? `/board?ticket=${encodeURIComponent(ref)}` : url} name={`Ticket ${ref}`}>
      {shortRef(ref)}
    </CheckedLink>
  );
}

function PullLink({ link: { ref, url } }: { link: SummaryLink }) {
  return (
    <CheckedLink to={url} name={`Pull request ${ref}`}>
      {shortRef(ref)}
    </CheckedLink>
  );
}

/** A link in a text: a page of this app in this tab, another https:// site in a new one, and an unsafe address as text. */
function CheckedLink({ to, name, title, children }: { to: string; name?: string; title?: string; children: string }) {
  const target = linkTarget(to);
  if (target.open === "none") return <span title={title}>{children}</span>;
  const newTab = target.open === "tab";
  return (
    <a href={target.href} title={title} aria-label={`${name ?? children}${newTab ? " (opens in a new tab)" : ""}`} {...(newTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
      {children}
    </a>
  );
}
