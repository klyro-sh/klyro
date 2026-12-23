import { type ReactNode, useEffect, useId, useReducer, useState, useSyncExternalStore } from "react";
import { duration, type RelatedLink, type ShippedDetails, type ShippedItem, type ShippedView } from "../../../src/web/shared";
import { api } from "../api";
import { ErrorState, FactList, type FactListProps, LinkRow, ListDetail, ListRow, LoadingState, Select, SidePanel, useChosen } from "../components";
import { dayOf } from "../day";
import { type TrackNames, useTrackNames } from "../track-names";
import { usePoll } from "../usePoll";
import "./shipped.css";

/** A row of the list: the item, its id in the address, and a key of its own that no newer item can take over. */
interface Entry {
  readonly item: ShippedItem;
  readonly id: string;
  readonly key: string;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Every item with its id, newest first as the server sends them: of two with one id, the older gets its time after it. */
function entriesOf(data: ShippedView | undefined): Entry[] {
  const ids = new Set<string>();
  const keys = new Set<string>();
  const free = (taken: Set<string>, wanted: string, at: string) => {
    let id = wanted;
    while (taken.has(id.toLowerCase())) id += `@${at}`;
    taken.add(id.toLowerCase());
    return id;
  };
  return (data?.days ?? []).flatMap((day) =>
    day.items.map((item) => {
      const ref = item.pr ?? item.ticket;
      const dated = `${ref ?? item.track}@${item.at}`;
      return { item, id: free(ids, ref ?? dated, item.at), key: free(keys, dated, item.at) };
    }),
  );
}

const NARROW = "(max-width: 720px)";
const narrowNow = () => typeof matchMedia !== "function" || matchMedia(NARROW).matches;
function onNarrow(changed: () => void): () => void {
  if (typeof matchMedia !== "function") return () => {};
  const query = matchMedia(NARROW);
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
}

/** Draws the page again each minute, so that "Today" does not outlive its day while no event comes. */
function useMinutes(): void {
  const [, draw] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const timer = setInterval(draw, 60_000);
    return () => clearInterval(timer);
  }, []);
}

/** What the page remembers of its open item, beside the address. */
interface Kept {
  /** The key of the item that opened by itself; undefined before the first answer, null once that is over for good. */
  readonly auto: string | null | undefined;
  /** The item the address opened, so that a newer one of the same ticket does not take its place. */
  readonly held: { readonly id: string; readonly key: string } | undefined;
}

interface Seen {
  /** The item the address names. It can hold anything: it is only compared with the ids and tickets of the list. */
  readonly id: string | undefined;
  readonly entries: readonly Entry[];
  /** Whether the list was read. */
  readonly loaded: boolean;
  readonly narrow: boolean;
}

/** What to remember after `kept`, now that the page sees this. The same object when nothing changed, and so also when asked again with its own answer. */
function keep(kept: Kept, { id, entries, loaded, narrow }: Seen): Kept {
  const listed = (key: string) => entries.some((e) => e.key === key);
  let { auto, held } = kept;
  if (id !== undefined) {
    auto = null;
    if (held?.id !== id) {
      const named = entries.find((e) => same(e.id, id)) ?? entries.find((e) => e.item.ticket !== undefined && same(e.item.ticket, id));
      held = named && { id, key: named.key };
    }
  } else {
    held = undefined;
    // The newest item opens by itself at most once: at the first answer, on a wide window.
    if (auto === undefined && loaded) auto = entries[0]?.key ?? null;
    if (loaded && typeof auto === "string" && (narrow || !listed(auto))) auto = null;
  }
  return auto === kept.auto && held === kept.held ? kept : { auto, held };
}

/** The open item: the one the address names, else the one that opened by itself. */
function useOpenItem(entries: readonly Entry[], loaded: boolean) {
  const chosen = useChosen("item");
  const id = chosen.id;
  const narrow = useSyncExternalStore(onNarrow, narrowNow);
  const [stored, setKept] = useState<Kept>({ auto: undefined, held: undefined });
  // Set while rendering, so that no frame shows the old item. It settles in one pass: `keep` gives its own answer back.
  const kept = keep(stored, { id, entries, loaded, narrow });
  if (kept !== stored) setKept(kept);
  const key = id === undefined ? kept.auto : kept.held?.key;
  const entry = entries.find((e) => e.key === key);

  return {
    entry,
    /** The address names an item that the list does not have. */
    unknown: loaded && id !== undefined && entry === undefined,
    open(next: Entry) {
      if (next.key === entry?.key && id !== undefined) return;
      setKept({ auto: null, held: { id: next.id, key: next.key } });
      chosen.choose(next.id);
    },
    close() {
      setKept((now) => ({ ...now, auto: null }));
      if (id !== undefined) chosen.close();
    },
  };
}

export function Shipped() {
  const polled = usePoll(() => api<ShippedView>("/api/shipped"), 60_000, { on: ["merged", "ticket-closed"] });
  const data = polled.data;
  const names = useTrackNames();
  /** The track the owner filters by; undefined is all of them. */
  const [track, setTrack] = useState<string>();
  useMinutes();
  const entries = entriesOf(data);
  const { entry: opened, unknown, open, close } = useOpenItem(entries, data !== undefined);
  const shown = track === undefined ? entries : entries.filter((e) => same(e.item.track, track));
  const timeZone = data?.timeZone;

  return (
    <section className={opened === undefined ? "view shipped" : "view shipped shipped-open"}>
      <div className="shipped-top">
        <div className="view-head">
          <div className="shipped-heading">
            <h1>{data === undefined ? "Shipped" : mergedText(shown.filter((e) => e.item.closed !== true).length)}</h1>
            {timeZone !== undefined && <span className="muted">{timeZone}</span>}
          </div>
          <Select
            className="shipped-filter"
            label="Track"
            value={track ?? ""}
            options={[{ value: "", label: "All tracks" }, ...trackOptions(entries, track, names)]}
            onChange={(value) => {
              setTrack(value === "" ? undefined : value);
              close();
            }}
          />
        </div>
        {polled.error !== undefined && <ErrorState title="Could not load" message={polled.error} onRetry={() => void polled.reload()} />}
        {data?.unread !== undefined && <ErrorState title="Some tracks could not be read" message={`Could not read the events of ${data.unread.join(", ")}.`} />}
        {unknown && <p className="muted">That item is not among the last 7 days.</p>}
      </div>
      {data === undefined && polled.error === undefined && <LoadingState />}
      {data !== undefined && (
        <ListDetail
          shape="panel"
          listLabel="Merged tickets"
          list={data.days.map((day) => (
            <Day key={day.date} date={day.date} entries={shown.filter((e) => day.items.includes(e.item))} timeZone={data.timeZone} opened={opened} onOpen={open} />
          ))}
          detail={opened !== undefined && <ItemPanel key={opened.key} item={opened.item} timeZone={data.timeZone} onClose={close} />}
          onClose={close}
        />
      )}
    </section>
  );
}

const mergedText = (count: number) => `${count === 0 ? "Nothing" : count} merged in 7 days`;

/** The tracks with an item in the list, and the chosen one, by short name; tracks that share a name show their ref too. */
function trackOptions(entries: readonly Entry[], chosen: string | undefined, { nameOf, withRef }: TrackNames): Array<{ value: string; label: string }> {
  const refs = new Map(chosen === undefined ? [] : [[chosen.toLowerCase(), chosen]]);
  for (const { item } of entries) if (!refs.has(item.track.toLowerCase())) refs.set(item.track.toLowerCase(), item.track);
  const all = [...refs.values()];
  return all
    .map((ref) => ({ value: ref, label: all.some((other) => other !== ref && same(nameOf(other), nameOf(ref))) ? withRef(ref) : nameOf(ref) }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const timeOf = (at: string, timeZone: string) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone });
const titleOf = (item: ShippedItem) => item.title ?? item.ticket ?? item.detail;

interface DayProps {
  date: string;
  entries: readonly Entry[];
  timeZone: string;
  opened: Entry | undefined;
  onOpen: (entry: Entry) => void;
}

function Day({ date, entries, timeZone, opened, onOpen }: DayProps) {
  const { nameOf } = useTrackNames();
  const heading = useId();
  const first = entries[0];
  if (first === undefined) return null;
  const day = dayOf(first.item.at, new Date(), { timeZone });
  return (
    <section className="shipped-day" aria-labelledby={heading}>
      <h2 id={heading}>
        {day === "today" || day === "yesterday" ? capital(day) : formatDay(date)} <span className="shipped-count">{entries.length}</span>
      </h2>
      <ul className="shipped-list">
        {entries.map((entry) => (
          <li key={entry.key}>
            <ListRow
              className="shipped-row"
              lead={timeOf(entry.item.at, timeZone)}
              title={titleOf(entry.item)}
              status={
                <>
                  {entry.item.closed === true && <><span className="shipped-closed">Closed, already fixed</span> </>}
                  <span className="shipped-track" title={entry.item.track}>
                    {nameOf(entry.item.track)}
                  </span>
                </>
              }
              chosen={entry.key === opened?.key}
              onClick={() => onOpen(entry)}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** "Wednesday, 10 December" for a YYYY-MM-DD day. */
function formatDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1)).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
}

type Read = { readonly details?: ShippedDetails; readonly error?: string };

/** One merge's details, read as the item opens. Only an item with a merged PR has any; `pr` is the list's own ref, never the address's. */
function useDetails(pr: string | undefined) {
  const [read, setRead] = useState<Read>({});
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (pr === undefined) return;
    let live = true;
    setRead({});
    api<ShippedDetails>(`/api/shipped/details?pr=${encodeURIComponent(pr)}`).then(
      (details) => live && setRead({ details }),
      (e: unknown) => live && setRead({ error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      live = false;
    };
  }, [pr, attempt]);
  return { ...read, loading: pr !== undefined && read.details === undefined && read.error === undefined, retry };
}

/** The open item: what the list knows at once, and the details once they are read. All of it is text, some from GitHub. */
function ItemPanel({ item, timeZone, onClose }: { item: ShippedItem; timeZone: string; onClose: () => void }) {
  const { nameOf } = useTrackNames();
  const closed = item.closed === true;
  const { details, error, loading, retry } = useDetails(closed ? undefined : item.pr);
  const change = details?.change;
  const day = dayOf(item.at, new Date(), { timeZone });
  const what = closed ? item.detail : change?.type !== undefined ? change.text : undefined;
  return (
    <SidePanel title={item.title ?? (change !== undefined && change.type === undefined ? change.text : titleOf(item))} onClose={onClose}>
      <p className="muted shipped-when">
        {closed ? `Closed ${day}` : capital(day)} at {timeOf(item.at, timeZone)}, <span title={item.track}>{nameOf(item.track)}</span>
      </p>
      {loading && <LoadingState />}
      {error !== undefined && <ErrorState title="Could not read the details" message={error} onRetry={retry} />}
      {what !== undefined && <p className="shipped-what">{what}</p>}
      {details !== undefined && <FactList facts={factsOf(details, item.at, timeZone)} />}
      {details?.limited === true && <p className="muted">GitHub is rate limited, so some details are missing. Open it again later.</p>}
      <Links related={item.related ?? []} />
    </SidePanel>
  );
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function reviewText({ verdict, rounds }: NonNullable<ShippedDetails["review"]>): string {
  if (verdict === "changes-requested") return `Asked for changes, ${count(rounds, "round")}`;
  return rounds === 1 ? "Approved first time" : `Approved after ${count(rounds, "round")}`;
}

const CHECKS = { success: "All passed", failure: "Some failed", pending: "Still running" } as const;

/** "Approved the merge at 11:40", with the day when it is not the day of the merge. */
function approvalText(approvedAt: string, mergedAt: string, timeZone: string): string {
  const now = new Date();
  const day = dayOf(approvedAt, now, { timeZone });
  const when = day === dayOf(mergedAt, now, { timeZone }) ? "" : day === "today" || day === "yesterday" ? ` ${day}` : ` on ${day}`;
  return `Approved the merge${when} at ${timeOf(approvedAt, timeZone)}`;
}

function nextList({ items, more }: NonNullable<ShippedDetails["next"]>): ReactNode {
  return (
    <ul className="shipped-next">
      {items.map((t) => (
        <li key={t.ref}>
          {t.title} <span className="muted">{t.ref}</span>
        </li>
      ))}
      {more > 0 && <li>{items.length > 0 ? `and ${more} more` : `${more} more`}</li>}
    </ul>
  );
}

/** What the details say, a line each; one whose field is missing is left out. */
function factsOf({ builtMs, review, checks, size, owner, next }: ShippedDetails, mergedAt: string, timeZone: string): FactListProps["facts"] {
  const facts: Array<{ label: string; value: ReactNode }> = [];
  if (builtMs !== undefined) facts.push({ label: "Built in", value: duration(builtMs) });
  if (review !== undefined) facts.push({ label: "AI review", value: reviewText(review) });
  if (checks !== undefined) facts.push({ label: "Checks", value: CHECKS[checks] });
  if (size !== undefined) facts.push({ label: "Size", value: `${count(size.files, "file")}, ${count(size.added, "line")} added, ${size.removed} removed` });
  // Without `owner` nothing is said: a merge by hand looks the same (SPEC.md "API", Shipped details).
  if (owner !== undefined) facts.push({ label: "You", value: approvalText(owner.approvedAt, mergedAt, timeZone) });
  if (next !== undefined && next.items.length + next.more > 0) facts.push({ label: "Comes next", value: nextList(next) });
  return facts;
}

const LINKS = [
  { kind: "change", label: "Pull request" },
  { kind: "ticket", label: "Ticket and brief" },
  { kind: "track", label: "Track" },
] as const;

/** Where the item leads. LinkRow checks each address, and one with none says why. */
function Links({ related }: { related: readonly RelatedLink[] }) {
  const { nameOf } = useTrackNames();
  if (related.length === 0) return null;
  return (
    <>
      <h3>Open</h3>
      {LINKS.flatMap(({ kind, label }) =>
        related
          .filter((link) => link.kind === kind)
          .map((link, i) =>
            link.href === undefined ? (
              <p key={`${kind}${i}`} className="muted shipped-missing">
                {label} ({link.missing ?? "no link"})
              </p>
            ) : (
              <LinkRow key={`${kind}${i}`} label={label} value={kind === "track" ? nameOf(link.label) : link.label} to={link.href} />
            ),
          ),
      )}
    </>
  );
}
