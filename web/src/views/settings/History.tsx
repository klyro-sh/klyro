import { useContext, useId, useMemo, useRef, useState } from "react";
import { CLIENT_WORDS } from "../../../../src/web/shared-activity";
import { SETTINGS_HISTORY_READ, type SettingsHistoryEntry, type SettingsHistoryView } from "../../../../src/web/shared-admin";
import { settingHelp } from "../../../../src/web/shared-settings-help";
import { api } from "../../api";
import { byDay, keyed, timeOf } from "../../by-day";
import { Button, EmptyState, ErrorState, FactList, LoadingState, Select, TextField } from "../../components";
import { useTrackNames } from "../../track-names";
import { usePoll } from "../../usePoll";
import { settingHref } from "./areas";
import { askedFor, choicesOf, foldChanges, type FoldSaid, type HistoryFilters, type HistoryLine, type HistoryRow, matching, NO_FILTERS, readRow } from "./history-find";
import type { SettingName } from "./history-words";
import { SectionHeading } from "./SectionHeading";
import { RowMore, SettingLinks } from "./SettingRow";

/** The most rows the page shows; a filter shows older ones. */
const ROWS_SHOWN = 200;

/** The section stays on the page as the others do; its list is there only while it is `open`, so each opening reads the log. The filters stay with the section. */
export function History({ open }: { open: boolean }) {
  const [filters, setFilters] = useState(NO_FILTERS);
  return (
    <section aria-labelledby="changes">
      <SectionHeading id="changes">History</SectionHeading>
      <p className="muted small">
        What each setting was before and after a change. Who changed it, and on which device, is in <a href="/system?tab=activity">Activity</a>.
      </p>
      {open && <Changes filters={filters} onFilters={setFilters} />}
    </section>
  );
}

interface FilterProps {
  readonly filters: HistoryFilters;
  readonly onFilters: (filters: HistoryFilters) => void;
}

function Changes(props: FilterProps) {
  // No event reports a new line, so the list reads again every minute, as the Activity tab does.
  const { data, error, reload } = usePoll(() => api<SettingsHistoryView>("/api/admin/settings-history"), 60_000, { on: [], always: true });
  return (
    <>
      {error !== undefined && <ErrorState title="Could not load the history" message={error} onRetry={() => void reload()} />}
      {data === undefined && error === undefined && <LoadingState />}
      {data !== undefined && (data.entries.length === 0 ? <EmptyState title="No changes yet." /> : <Found entries={data.entries} {...props} />)}
      {data?.more === true && (
        <p className="muted small">
          Only the newest {SETTINGS_HISTORY_READ} changes are searched. Older ones are in <code>settings.log</code>, in Klyro's state folder.
        </p>
      )}
    </>
  );
}

/** The filters, and the rows they leave under their days. */
function Found({ entries, filters, onFilters }: FilterProps & { entries: readonly SettingsHistoryEntry[] }) {
  const names = useTrackNames();
  const controls = useRef<HTMLDivElement>(null);
  const folded = useMemo(() => foldChanges(entries), [entries]);
  const rows = useMemo(() => folded.map((lines) => readRow(lines, names.nameOf)), [folded, names]);
  const { areas, tracks, clients } = choicesOf(rows, filters, names);
  const found = matching(rows, filters);
  const asked = askedFor(filters);
  const set = (part: Partial<HistoryFilters>) => onFilters({ ...filters, ...part });
  const clear = () => {
    onFilters(NO_FILTERS);
    controls.current?.querySelector<HTMLElement>(".k-select")?.focus();
  };
  return (
    <>
      <div ref={controls} className="setting-filters">
        <Select label="Area" value={filters.area} options={areas} onChange={(area) => set({ area })} />
        <Select label="Track" value={filters.track} options={tracks} onChange={(track) => set({ track })} />
        <Select label="Made from" value={filters.client} options={clients} onChange={(client) => set({ client })} />
        <TextField type="search" label="Search the history" value={filters.search} onChange={(event) => set({ search: event.target.value })} />
      </div>
      <p className="muted small" role="status">
        {/* Keyed, so the same count for another filter is said again. */}
        {asked !== undefined && <span key={asked}>{`${found.length} of ${rows.length} rows`}</span>}
      </p>
      {found.length === 0 && <EmptyState title="Nothing matches these filters." action={<Button onClick={clear}>Clear the filters</Button>} />}
      {byDay(found.slice(0, ROWS_SHOWN)).map(([day, shown]) => (
        <Day key={day} day={day} rows={shown} />
      ))}
      {found.length > ROWS_SHOWN && <p className="muted small">Only the newest {ROWS_SHOWN} rows are shown. A filter shows older ones.</p>}
    </>
  );
}

/** What tells a line from another. */
const saysOf = ({ entry }: HistoryLine) => [entry.at, entry.command];
/** A row is known by its oldest line, so an open one stays open when a newer change joins it. */
const rowSays = ({ lines }: HistoryRow) => saysOf(lines.at(-1) ?? lines[0]);

function Day({ day, rows }: { day: string; rows: readonly HistoryRow[] }) {
  const heading = useId();
  return (
    <section>
      <h3 id={heading}>{day}</h3>
      <ul className="setting-history" aria-labelledby={heading}>
        {keyed(rows, rowSays).map(([key, { lines, fold }]) => (
          <li key={key}>{fold === undefined ? <Change line={lines[0]} /> : <Fold lines={lines} fold={fold} />}</li>
        ))}
      </ul>
    </section>
  );
}

function Change({ line: { entry, said, client } }: { line: HistoryLine }) {
  const { setting, what, code, about, looser, note } = said;
  return (
    <>
      <div className="setting-text">
        <RowName setting={setting} />
        <p>{code === true ? <code>{what}</code> : what}</p>
        {looser === true && <p className="setting-line setting-looser">Loosens a safety check</p>}
        {note !== undefined && <p className="setting-line">{note}</p>}
        <p className="setting-line">
          <time dateTime={entry.at}>{timeOf(entry.at)}</time> · {CLIENT_WORDS[client]}
        </p>
      </div>
      <RowMore about={about}>
        <FactList facts={factsOf(entry)} />
      </RowMore>
    </>
  );
}

/** Several changes of one setting as one row, which opens to each of them. */
function Fold({ lines, fold: { what, loosened } }: { lines: HistoryRow["lines"]; fold: FoldSaid }) {
  const [{ said, client }] = lines;
  const times = lines.map(({ entry }) => entry.at).sort((a, b) => Date.parse(a) - Date.parse(b));
  const [first = "", last = ""] = [times[0], times.at(-1)];
  return (
    <>
      <div className="setting-text">
        <RowName setting={said.setting} />
        <p>{what}</p>
        {loosened !== undefined && <p className="setting-line setting-looser">{loosened === "now" ? "Loosens a safety check" : "Loosened a safety check in between"}</p>}
        <p className="setting-line">
          {timeOf(first) !== timeOf(last) && (
            <>
              <time dateTime={first}>{timeOf(first)}</time> to{" "}
            </>
          )}
          <time dateTime={last}>{timeOf(last)}</time> · {CLIENT_WORDS[client]}
        </p>
      </div>
      <details className="setting-fold">
        <summary>
          {lines.length} changes<span className="k-sr-only"> of {said.about}</span>
        </summary>
        <ul className="setting-fold-lines">
          {keyed(lines, saysOf).map(([key, line]) => (
            <li key={key}>
              <Change line={line} />
            </li>
          ))}
        </ul>
      </details>
    </>
  );
}

function RowName({ setting }: { setting: SettingName | undefined }) {
  if (setting === undefined) return null;
  return (
    <p className="setting-name">
      <Name {...setting} />
    </p>
  );
}

/** The setting's name, as a link to its row where the page has one. */
function Name({ name, row }: SettingName) {
  const go = useContext(SettingLinks);
  if (row === undefined) return name;
  const href = settingHref(row.key, row.scope);
  return (
    <a href={href} onClick={(event) => go?.(event, href)}>
      {name}
    </a>
  );
}

/** What More holds: the line as the log has it. */
function factsOf({ at, command, note, change }: SettingsHistoryEntry) {
  const sides = [change?.before, change?.after];
  const units = change !== undefined && sides.some((side) => typeof side === "number") ? settingHelp(change.setting)?.units : undefined;
  const side = (label: string, value: unknown) => (value === undefined ? [] : [{ label, value: <code>{JSON.stringify(value)}</code> }]);
  return [
    { label: "Command", value: <code>{command}</code> },
    ...side("Before", change?.before),
    ...side("After", change?.after),
    ...(units === undefined ? [] : [{ label: "Unit", value: units }]),
    ...(note === undefined ? [] : [{ label: "Note", value: note }]),
    { label: "Time", value: <time dateTime={at}>{new Date(at).toLocaleString([], { dateStyle: "long", timeStyle: "medium" })}</time> },
  ];
}
