import { type ReactNode, type RefObject, useId, useLayoutEffect, useRef, useState } from "react";
import type { RelatedLink } from "../../../../src/web/shared";
import { type ActionRequest, actionCommand } from "../../../../src/web/shared-actions";
import { EXPIRED_SHOWN_DAYS, type FindingRow } from "../../../../src/web/shared-admin";
import { type ActionSpec, useActions, useDialogOpen } from "../../action-dialog";
import { useBarPlace } from "../../bar-place";
import { Badge, Button, Checkbox, EmptyState, ErrorState, FactList, Select, TextField } from "../../components";
import { dayOf } from "../../day";
import { FocusKeeper } from "../../focus-keeper";
import { RelatedBar } from "../../related";
import { askedFor, choicesOf, countLine, type FindingFilters, findFindings, type FindingGroup, NO_FILTERS, priorityWords } from "./findings-find";
import { canSelect, noDismissReason, noTicketReason, type Reason, stillSelected } from "./findings-select";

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
 * finding promote` and `dismiss`. Several can be ticked for one of the two.
 * Their text was written by a session, so it
 * is shown only as text.
 */
export function Findings({ rows, error, expired }: FindingsProps) {
  // Renders the section again as the dialog closes, for FocusKeeper.
  useDialogOpen();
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
  const selectable = matching.filter(canSelect);
  // During the render: no request and no count may ever hold a finding whose row does not show.
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const selected = stillSelected(ticked, shown.flatMap((group) => group.rows));
  if (selected.length !== ticked.size) setTicked(new Set(selected.map((row) => row.id)));
  const tick = (id: string, on: boolean) => setTicked((now) => new Set(on ? [...now, id] : [...now].filter((other) => other !== id)));
  const tickAll = (on: boolean) => {
    if (on) setLimit(Math.max(limit, matching.length));
    setTicked(new Set(on ? selectable.map((row) => row.id) : []));
  };
  const clearSelection = () => {
    // By hand too: Safari does not focus a pressed button, so FocusKeeper would see no focus to keep.
    selectionStart(section)?.focus();
    setTicked(new Set());
  };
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
          reason. Tick several to dismiss them with one reason, or to make one ticket of those of one repo.
        </p>
        <p className="k-sr-only" role="status" data-selected-status="">
          {selected.length > 0 && selectedWords(selected.length)}
        </p>
        {error !== undefined && <ErrorState message={error} />}
        {rows.length === 0 && error === undefined && <EmptyState title="No open findings." />}
        {rows.length > 0 && (
          <>
            <p className="improve-intro muted">{countLine(rows)}</p>
            {filtered && <Filters rows={rows} filters={filters} found={matching.length} onChange={change} />}
            {matching.length === 0 && <EmptyState title="Nothing matches these filters." action={<Button onClick={clear}>Clear the filters</Button>} />}
            {selectable.length > 1 && <SelectAll count={selectable.length} leftOut={matching.length - selectable.length} checked={selected.length === selectable.length} onChange={tickAll} />}
            <Groups groups={shown} ticked={ticked} onTick={tick} named={new Set(rows.map((row) => row.repo)).size > 1} tracksFailed={error !== undefined} />
            {left > 0 && (
              <Button variant="secondary" onClick={showMore}>
                Show more ({left} left)
              </Button>
            )}
            {selected.length > 0 && <SelectedBar rows={selected} tracksFailed={error !== undefined} onClear={clearSelection} />}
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

/** Where the focus goes from the bar or "Select all" once that is gone. */
function selectionStart(section: SectionRef): HTMLElement | null | undefined {
  return section.current?.querySelector<HTMLElement>(".improve-select-all input") ?? shownIn(section)[0] ?? section.current?.querySelector<HTMLElement>("h3");
}

/** Where the focus goes when an update takes away what had it: the finding that now stands where that one stood, else the last one, else the heading; from a filter that went, the first filter; and from the bar or "Select all", `selectionStart`. */
function useFindingFocus(section: SectionRef) {
  /** Where each element that had the focus stood, for once it is gone. */
  const places = useRef(new WeakMap<Element, number | "filters" | "selection">());
  return {
    // Asked while `at` is still on the page, so its place can be read.
    keeps: (at: Element) => {
      if (section.current?.contains(at) !== true) return false;
      const place = shownIn(section).findIndex((row) => row.contains(at));
      const part = at.closest(".improve-filters") !== null ? "filters" : at.closest(".improve-bar, .improve-select-all") !== null ? "selection" : undefined;
      places.current.set(at, part ?? (place === -1 ? Number.POSITIVE_INFINITY : place));
      return true;
    },
    target: (lost: Element) => {
      const place = places.current.get(lost);
      if (place === "selection") return selectionStart(section);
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

const selectedWords = (count: number): string => `${count} selected`;

function SelectAll({ count, leftOut, checked, onChange }: { count: number; leftOut: number; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className="improve-select-all">
      <Checkbox label={`Select all ${count}`} checked={checked} onChange={onChange} />
      {leftOut > 0 && (
        <p className="muted small">
          {leftOut} in a ticket or with an unfinished promotion {leftOut === 1 ? "is" : "are"} left out.
        </p>
      )}
    </div>
  );
}

/** What the owner can do with the ticked findings, over the end of the window while the list scrolls. */
function SelectedBar({ rows, tracksFailed, onClear }: { rows: readonly FindingRow[]; tracksFailed: boolean; onClear: () => void }) {
  const { ask } = useActions();
  const bar = useRef<HTMLDivElement>(null);
  useBarPlace(bar, true);
  return (
    <div ref={bar} className="improve-bar" role="group" aria-label="Selected problems">
      <p>{selectedWords(rows.length)}</p>
      <div className="improve-bar-actions">
        <BarButton reason={noTicketReason(rows, tracksFailed)} onPress={() => ask(ticketSpec(rows))}>
          Make one ticket
        </BarButton>
        <BarButton reason={noDismissReason(rows)} onPress={() => ask(dismissSpec(rows))}>
          Dismiss
        </BarButton>
        <Button variant="text" onClick={onClear}>
          Clear the selection
        </Button>
      </div>
    </div>
  );
}

/** A button of the bar and, when it is off, why. Not `disabled`: a button that turns off by itself would lose the focus. */
function BarButton({ reason, onPress, children }: { reason: Reason | undefined; onPress: () => void; children: ReactNode }) {
  const why = useId();
  return (
    <>
      <Button
        variant="secondary"
        aria-disabled={reason !== undefined ? "true" : undefined}
        aria-describedby={reason !== undefined ? why : undefined}
        onClick={() => {
          if (reason === undefined) onPress();
        }}
      >
        {children}
      </Button>
      {reason !== undefined && (
        <p id={why} className="improve-bar-why small">
          {reason.text}
          {reason.command !== undefined && (
            <>
              {" "}
              <code>{reason.command}</code>.
            </>
          )}
        </p>
      )}
    </>
  );
}

interface GroupsProps {
  /** Puts each path's repo beside it. */
  readonly named: boolean;
  readonly tracksFailed: boolean;
  readonly ticked: ReadonlySet<string>;
  readonly onTick: (id: string, on: boolean) => void;
}

/** The findings under their paths. */
function Groups({ groups, ...rest }: GroupsProps & { groups: readonly FindingGroup[] }) {
  return groups.map((group) => <Group key={group.key} group={group} {...rest} />);
}

function Group({ group, named, tracksFailed, ticked, onTick }: GroupsProps & { group: FindingGroup }) {
  const heading = useId();
  return (
    <>
      <h4 id={heading} className="improve-path">
        <code>{group.path}</code>
        {named && <span className="muted"> in {group.repo}</span>}
      </h4>
      <ul className="improve-list" aria-labelledby={heading}>
        {group.rows.map((row) => (
          <li key={row.id} className="improve-row improve-finding" tabIndex={-1}>
            {/* There for every row, so that the texts line up. */}
            <div className="improve-select">{canSelect(row) && <Checkbox label={`Select ${row.id}`} labelHidden checked={ticked.has(row.id)} onChange={(on) => onTick(row.id, on)} />}</div>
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

/** The rest of a request about `rows`: the ids after the first, in the order of the page; nothing for one. */
const others = (rows: readonly FindingRow[]): { others?: readonly string[] } => (rows.length > 1 ? { others: rows.slice(1).map((row) => row.id) } : {});

/** How a dialog names what it is about: one finding by its text, several by a list that starts closed. */
const quoted = (rows: readonly FindingRow[]): Pick<ActionSpec, "about" | "quotes"> =>
  rows.length > 1 ? { quotes: rows.map((row) => ({ id: row.id, text: row.what })) } : { about: `The finding: "${rows[0]?.what ?? ""}"` };

/** The dialog that makes one ticket of `rows`, findings of one repo. */
function ticketSpec(rows: readonly FindingRow[]): ActionSpec {
  const id = rows[0]?.id ?? "";
  const tracks = rows[0]?.tracks ?? [];
  const several = rows.length > 1;
  return {
    title: several ? `Make one ticket from ${rows.length} problems` : `Make a ticket from ${id}`,
    ...quoted(rows),
    text: several
      ? `Opens one klyro:new issue for them, as a ticket of the track you pick. ${id} closes now; the others close when the ticket is merged.`
      : "Opens a klyro:new issue for it in its repo, as a ticket of the track you pick.",
    fields: [{ name: "track", label: "Track", type: "select", options: tracks, initial: tracks[0] ?? "" }],
    build: (v): ActionRequest | undefined => (typeof v.track === "string" && v.track !== "" ? { kind: "finding-promote", id, ...others(rows), track: v.track } : undefined),
    runLabel: "Make a ticket",
  };
}

/** What stays as it is when one finding is dismissed. */
function staysText({ taken, promotion }: FindingRow): string | undefined {
  if (taken !== undefined) return `${taken.ticket} stays as it is.`;
  return promotion?.issue !== undefined ? `${promotion.issue} stays open on GitHub.` : undefined;
}

/** The dialog that dismisses `rows` with one reason. */
function dismissSpec(rows: readonly FindingRow[]): ActionSpec {
  const id = rows[0]?.id ?? "";
  const stays = rows.length === 1 && rows[0] !== undefined ? staysText(rows[0]) : undefined;
  return {
    title: rows.length > 1 ? `Dismiss ${rows.length} problems` : `Dismiss ${id}`,
    ...quoted(rows),
    ...(stays !== undefined ? { text: stays } : {}),
    fields: [{ name: "reason", label: "Why it needs no work", type: "textarea" }],
    build: (v): ActionRequest | undefined => {
      const reason = typeof v.reason === "string" ? v.reason.trim() : "";
      return reason !== "" ? { kind: "finding-dismiss", id, ...others(rows), reason } : undefined;
    },
    runLabel: "Dismiss",
  };
}

/** A finding's buttons, each opening the action dialog, which quotes the finding. The id is in their names and in the dialog, so the owner sees which one it is. */
function FindingActions({ row }: { row: FindingRow }) {
  const { ask } = useActions();
  return (
    <div className="improve-actions">
      {row.tracks.length > 0 && (
        <Button variant="text" aria-label={`Make a ticket: ${row.id}`} onClick={() => ask(ticketSpec([row]))}>
          Make a ticket
        </Button>
      )}
      <Button variant="text" aria-label={`Dismiss: ${row.id}`} onClick={() => ask(dismissSpec([row]))}>
        Dismiss
      </Button>
    </div>
  );
}
