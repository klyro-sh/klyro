import { type RefObject, useId, useLayoutEffect, useRef, useState } from "react";
import type { RelatedLink } from "../../../../src/web/shared";
import { actionCommand } from "../../../../src/web/shared-actions";
import { EXPIRED_SHOWN_DAYS, type FindingRow } from "../../../../src/web/shared-admin";
import { useActions } from "../../action-dialog";
import { Badge, Button, EmptyState, ErrorState, FactList, Select, TextField } from "../../components";
import { dayOf } from "../../day";
import { FocusKeeper } from "../../focus-keeper";
import { RelatedBar } from "../../related";
import { askedFor, choicesOf, countLine, type FindingFilters, findFindings, type FindingGroup, NO_FILTERS, priorityWords } from "./findings-find";

/** How many findings show at first; with more open ones the filters show too. */
const AT_FIRST = 10;
/** How many more each press on "Show more" brings. */
const MORE = 20;

interface FindingsProps {
  readonly rows: readonly FindingRow[];
  readonly error: string | undefined;
  readonly expired: number;
}

/**
 * The open findings, in groups of one path, each with Make a ticket and
 * Dismiss, which go through the action dialog and the same code as `klyro
 * finding promote` and `dismiss`. Their text was written by a session, so it
 * is shown only as text.
 */
export function Findings({ rows, error, expired }: FindingsProps) {
  // The dialog's host renders its users again as the dialog closes, which FocusKeeper waits for.
  useActions();
  const [filters, setFilters] = useState(NO_FILTERS);
  const [limit, setLimit] = useState(AT_FIRST);
  // Once there, the filters stay until the owner leaves the tab.
  const [filtered, setFiltered] = useState(false);
  if (!filtered && rows.length > AT_FIRST) setFiltered(true);
  const section = useRef<HTMLElement>(null);
  const { keeps, target } = useFindingFocus(section);
  const arriveAt = useArrival(section, limit);

  const { matching, shown } = findFindings(rows, filters, limit);
  const left = matching.length - limit;
  const change = (next: FindingFilters) => {
    setFilters(next);
    setLimit(AT_FIRST);
  };
  const clear = () => {
    change(NO_FILTERS);
    section.current?.querySelector<HTMLElement>(".improve-filters .k-select")?.focus();
  };
  const showMore = () => {
    arriveAt(limit);
    setLimit(limit + MORE);
  };
  return (
    <section ref={section} aria-labelledby="improve-findings">
      <FocusKeeper keeps={keeps} target={target}>
        <h3 id="improve-findings" tabIndex={-1}>
          Small problems noticed
        </h3>
        <p className="improve-intro">
          Sessions noticed these outside their own tickets. Klyro calls them findings. The sessions thought them too minor for a ticket of their own, or did not rate them, so you can leave them alone. Klyro may close
          some by itself: one that a single session saw and none reported again for a long time, and one whose ticket was merged. Make a ticket opens a new ticket on a track. Dismiss closes one for good, with your
          reason.
        </p>
        {error !== undefined && <ErrorState message={error} />}
        {rows.length === 0 && error === undefined && <EmptyState title="No open findings." />}
        {rows.length > 0 && (
          <>
            <p className="improve-intro muted">{countLine(rows)}</p>
            {filtered && <Filters rows={rows} filters={filters} found={matching.length} onChange={change} />}
            {matching.length === 0 && <EmptyState title="Nothing matches these filters." action={<Button onClick={clear}>Clear the filters</Button>} />}
            <Groups groups={shown} named={new Set(rows.map((row) => row.repo)).size > 1} tracksFailed={error !== undefined} />
            {left > 0 && (
              <Button variant="secondary" onClick={showMore}>
                Show more ({left} left)
              </Button>
            )}
          </>
        )}
        {expired > 0 && (
          <p className="muted">
            Klyro closed {expired} old finding{expired === 1 ? "" : "s"} in the last {EXPIRED_SHOWN_DAYS} days: {expired === 1 ? "one session saw it once" : "one session saw each of them once"}.{" "}
            <code>klyro finding list --all</code> shows {expired === 1 ? "it" : "them"}.
          </p>
        )}
      </FocusKeeper>
    </section>
  );
}

type SectionRef = RefObject<HTMLElement | null>;

const shownIn = (section: SectionRef) => [...(section.current?.querySelectorAll<HTMLElement>(".improve-row") ?? [])];

/** Where the focus goes when an update takes away what had it: the finding that now stands where that one stood, else the last one, else the heading; and from a filter that went, the first filter. */
function useFindingFocus(section: SectionRef) {
  /** Where each element that had the focus stood, for once it is gone. */
  const places = useRef(new WeakMap<Element, number | "filters">());
  return {
    // Asked while `at` is still on the page, so its place can be read.
    keeps: (at: Element) => {
      if (section.current?.contains(at) !== true) return false;
      const place = shownIn(section).findIndex((row) => row.contains(at));
      places.current.set(at, at.closest(".improve-filters") !== null ? "filters" : place === -1 ? Number.POSITIVE_INFINITY : place);
      return true;
    },
    target: (lost: Element) => {
      const place = places.current.get(lost);
      const filter = place === "filters" ? section.current?.querySelector<HTMLElement>(".improve-filters .k-select") : undefined;
      const rows = shownIn(section);
      return filter ?? (typeof place === "number" ? rows[place] : undefined) ?? rows.at(-1) ?? section.current?.querySelector<HTMLElement>("h3");
    },
  };
}

/** Gives the focus to the finding at a place of the list once a new `limit` shows it; only a press asks for one. */
function useArrival(section: SectionRef, limit: number): (place: number) => void {
  const arriving = useRef<number>(undefined);
  useLayoutEffect(() => {
    const place = arriving.current;
    arriving.current = undefined;
    if (place !== undefined) shownIn(section)[place]?.focus();
  }, [section, limit]);
  return (place) => {
    arriving.current = place;
  };
}

function Filters({ rows, filters, found, onChange }: { rows: readonly FindingRow[]; filters: FindingFilters; found: number; onChange: (filters: FindingFilters) => void }) {
  const { repos, priorities } = choicesOf(rows, filters);
  const asked = askedFor(filters);
  const set = (part: Partial<FindingFilters>) => onChange({ ...filters, ...part });
  return (
    <>
      <div className="improve-filters">
        {/* All repos, and more than one of them. */}
        {repos.length > 2 && <Select label="Repo" value={filters.repo} options={repos} onChange={(repo) => set({ repo })} />}
        <Select label="Priority" value={filters.priority} options={priorities} onChange={(priority) => set({ priority })} />
        <TextField type="search" label="Search the problems" value={filters.search} onChange={(event) => set({ search: event.target.value })} />
      </div>
      <p className="muted small" role="status">
        {/* Keyed, so the same count for another filter is said again. */}
        {asked !== undefined && <span key={asked}>{`${found} of ${rows.length} problems`}</span>}
      </p>
    </>
  );
}

/** The findings under their paths; `named` puts each path's repo beside it. */
function Groups({ groups, named, tracksFailed }: { groups: readonly FindingGroup[]; named: boolean; tracksFailed: boolean }) {
  return groups.map((group) => <Group key={group.key} group={group} named={named} tracksFailed={tracksFailed} />);
}

function Group({ group, named, tracksFailed }: { group: FindingGroup; named: boolean; tracksFailed: boolean }) {
  const heading = useId();
  return (
    <>
      <h4 id={heading} className="improve-path">
        <code>{group.path}</code>
        {named && <span className="muted"> in {group.repo}</span>}
      </h4>
      <ul className="improve-list" aria-labelledby={heading}>
        {group.rows.map((row) => (
          <li key={row.id} className="improve-row" tabIndex={-1}>
            <Finding row={row} tracksFailed={tracksFailed} />
          </li>
        ))}
      </ul>
    </>
  );
}

/** A finding's links that lead off this page: its own row (kind `finding`) and links that are missing are left out, since the row already says what they would. */
function findingLinks(links: readonly RelatedLink[] | undefined): RelatedLink[] {
  return (links ?? []).filter((l) => l.kind !== "finding" && l.href !== undefined);
}

function Finding({ row, tracksFailed }: { row: FindingRow; tracksFailed: boolean }) {
  return (
    <>
      <div className="improve-text">
        <p>{row.what}</p>
        <p className="muted small">
          {row.seen > 1 && `Seen ${row.seen} times · `}
          {priorityWords(row.priority)}
        </p>
        {row.promotion !== undefined && (
          <p className="small">
            <Badge tone="neutral">Promotion unfinished</Badge> {row.promotion.issue ?? "no issue yet"} on {row.promotion.track}; to finish it:{" "}
            <code>{actionCommand({ kind: "finding-promote", id: row.id, track: row.promotion.track })}</code>
          </p>
        )}
        {row.taken !== undefined && (
          <p className="small">
            <Badge tone="neutral">In a ticket</Badge>
          </p>
        )}
        <RelatedBar links={findingLinks(row.related)} label={`Related to ${row.id}`} />
        {row.tracks.length === 0 && row.taken === undefined && !tracksFailed && (
          <p className="muted small">
            No track of {row.repo}; add one with <code>klyro track add</code>
          </p>
        )}
        <details className="improve-more">
          <summary aria-label={`More about ${row.id}`}>More</summary>
          <FactList
            facts={[
              { label: "Id", value: <code>{row.id}</code> },
              { label: "Place", value: <code>{row.where}</code> },
              { label: "Repo", value: row.repo },
              { label: "First seen", value: <Day at={row.firstSeen} /> },
              { label: "Last seen", value: <Day at={row.lastSeen} /> },
            ]}
          />
        </details>
      </div>
      <FindingActions row={row} />
    </>
  );
}

function Day({ at }: { at: string }) {
  return (
    <time dateTime={at} title={at}>
      {dayOf(at, new Date())}
    </time>
  );
}

/** A finding's buttons, each opening the action dialog, which quotes the finding. The id is in their names and in the dialog, so the owner sees which one it is. */
function FindingActions({ row }: { row: FindingRow }) {
  const { ask } = useActions();
  const promotion = row.promotion;
  const about = `The finding: "${row.what}"`;
  const promote = () =>
    ask({
      title: `Make a ticket from ${row.id}`,
      about,
      text: "Opens a klyro:new issue for it in its repo, as a ticket of the track you pick.",
      fields: [{ name: "track", label: "Track", type: "select", options: row.tracks, initial: row.tracks[0] ?? "" }],
      build: (v) => (typeof v.track === "string" && v.track !== "" ? { kind: "finding-promote", id: row.id, track: v.track } : undefined),
      runLabel: "Make a ticket",
    });
  const dismiss = () =>
    ask({
      title: `Dismiss ${row.id}`,
      about,
      ...(row.taken !== undefined ? { text: `${row.taken.ticket} stays as it is.` } : promotion?.issue !== undefined ? { text: `${promotion.issue} stays open on GitHub.` } : {}),
      fields: [{ name: "reason", label: "Why it needs no work", type: "textarea" }],
      build: (v) => {
        const reason = typeof v.reason === "string" ? v.reason.trim() : "";
        return reason !== "" ? { kind: "finding-dismiss", id: row.id, reason } : undefined;
      },
      runLabel: "Dismiss",
    });
  return (
    <div className="improve-actions">
      {row.tracks.length > 0 && (
        <Button variant="text" aria-label={`Make a ticket: ${row.id}`} onClick={promote}>
          Make a ticket
        </Button>
      )}
      <Button variant="text" aria-label={`Dismiss: ${row.id}`} onClick={dismiss}>
        Dismiss
      </Button>
    </div>
  );
}
