import { useId, useState } from "react";
import { actionWords, CLIENT_WORDS } from "../../../src/web/shared-activity";
import { ACTIVITY_SHOWN, type ActivityClient, type ActivityRow, type ActivityView } from "../../../src/web/shared-admin";
import { api } from "../api";
import { Badge, EmptyState, ErrorState, LoadingState, Select } from "../components";
import { dayOf } from "../day";
import { usePoll } from "../usePoll";
import "./activity.css";

/** What `device` asks for to list the lines with no device. */
const NO_DEVICE = "none";

/** A picked device, with the name it had then: a later answer may not list it. */
interface PickedDevice {
  readonly id: string;
  readonly name: string;
}

/** One answer, with the address it was asked at: the page may already ask for another filter. */
interface Answer {
  readonly view: ActivityView;
  readonly query: string;
}

/** The address the tab reads for a filter; an empty part asks for any. */
export function activityQuery(client: string, device: string): string {
  const params = new URLSearchParams();
  if (client !== "") params.set("client", client);
  if (device !== "") params.set("device", device);
  const query = params.toString();
  return query === "" ? "/api/admin/activity" : `/api/admin/activity?${query}`;
}
const UNFILTERED = activityQuery("", "");

/** Each device's name by its id. Two devices of one label each add the start of their id. */
function deviceNames({ devices, devicesUnread }: ActivityView): ReadonlyMap<string, string> {
  return new Map(
    devices.map(({ id, label }) => {
      const start = id.slice(0, 8);
      if (label === undefined) return [id, `Device ${start}${devicesUnread === true ? "" : ", no longer registered here"}`];
      if (label === "") return [id, `Device ${start}`];
      return [id, devices.filter((d) => d.label === label).length > 1 ? `${label} (${start})` : label];
    }),
  );
}

/** The log has a client as long as it has a line, whatever the filter. */
const emptyText = (view: ActivityView) => (view.clients.length === 0 ? "Nothing is recorded yet." : "Nothing matches this filter.");

/** What a screen reader hears once a filter is answered, since the focus stays in the select. */
function filterResult({ view, query }: Answer): string {
  if (query === UNFILTERED) return "";
  const count = view.entries.length;
  return count === 0 ? emptyText(view) : count === 1 ? "One change" : `${count} changes`;
}

/**
 * Who made each of the owner's changes, from the activity log: where, on
 * which device, whether a passkey signed it and whether it succeeded. A line
 * may be written by hand, so all of its text is shown only as text.
 */
export function Activity() {
  const [client, setClient] = useState<ActivityClient | "">("");
  const [device, setDevice] = useState<PickedDevice>();
  const query = activityQuery(client, device?.id ?? "");
  // No event reports a new line, so the tab reads again every minute and after each change of the filter.
  const polled = usePoll<Answer>(async () => ({ view: await api<ActivityView>(query), query }), 60_000, { on: [], always: true, key: query });
  const answer = polled.data;
  return (
    <section className="view">
      <div className="view-head">
        <h2>Activity</h2>
      </div>
      <p className="muted activity-intro">
        The changes made in the web app and with <code>klyro</code> commands typed in a terminal, newest first: a recent history, not a complete one.
      </p>
      {polled.error !== undefined && <ErrorState title="Could not load the activity" message={polled.error} onRetry={() => void polled.reload()} />}
      {answer === undefined && polled.error === undefined && <LoadingState />}
      {answer !== undefined && <Shown answer={answer} stale={answer.query !== query} client={client} device={device} onClient={setClient} onDevice={setDevice} />}
    </section>
  );
}

interface ShownProps {
  readonly answer: Answer;
  /** Another filter is picked and its answer is not here, so the list is still the earlier one's. */
  readonly stale: boolean;
  readonly client: ActivityClient | "";
  readonly device: PickedDevice | undefined;
  readonly onClient: (client: ActivityClient | "") => void;
  readonly onDevice: (device: PickedDevice | undefined) => void;
}

function Shown({ answer, stale, client, device, onClient, onDevice }: ShownProps) {
  const { view } = answer;
  const names = deviceNames(view);
  const clients = client === "" || view.clients.includes(client) ? view.clients : [...view.clients, client];
  const devices = [...names].map(([value, label]) => ({ value, label }));
  if (device !== undefined && device.id !== NO_DEVICE && !names.has(device.id)) devices.push({ value: device.id, label: device.name });
  return (
    <>
      <div className="activity-filters">
        <Select
          label="Made from"
          value={client}
          options={[{ value: "", label: "Anywhere" }, ...clients.map((c) => ({ value: c, label: CLIENT_WORDS[c] }))]}
          onChange={(value) => onClient(clients.find((c) => c === value) ?? "")}
        />
        <Select
          label="Device"
          value={device?.id ?? ""}
          options={[{ value: "", label: "Any device" }, ...devices, { value: NO_DEVICE, label: "No device recorded" }]}
          onChange={(id) => onDevice(id === "" ? undefined : { id, name: devices.find((d) => d.value === id)?.label ?? "" })}
        />
      </div>
      {view.devicesUnread === true && <p className="muted">The devices' names could not be read.</p>}
      <p className={stale ? "muted" : "k-sr-only"} role="status">
        {/* Keyed, so the same count for another filter is said again. */}
        <span key={stale ? "stale" : answer.query}>{stale ? "This list still shows the earlier filter." : filterResult(answer)}</span>
      </p>
      <div aria-busy={stale}>
        {view.entries.length === 0 && <EmptyState title={emptyText(view)} />}
        {byDay(view.entries).map(([day, rows]) => (
          <Day key={day} day={day} rows={rows} names={names} />
        ))}
        {view.more && <p className="muted">Only the newest {ACTIVITY_SHOWN} are shown. A filter shows older ones.</p>}
      </div>
    </>
  );
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const timeOf = (at: string) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** The rows under each day of the browser's time zone, in the server's order. */
function byDay(rows: readonly ActivityRow[]): ReadonlyArray<readonly [day: string, rows: readonly ActivityRow[]]> {
  const now = new Date();
  const days = new Map<string, ActivityRow[]>();
  for (const row of rows) {
    const day = capital(dayOf(row.at, now));
    const listed = days.get(day);
    if (listed === undefined) days.set(day, [row]);
    else listed.push(row);
  }
  return [...days];
}

/** Each row with a key of what it says, so React keeps a line as itself when newer ones arrive; a number only tells equal ones apart. */
function keyed(rows: readonly ActivityRow[]): ReadonlyArray<readonly [key: string, row: ActivityRow]> {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const says = JSON.stringify([row.at, row.action, row.subject]);
    const nth = seen.get(says) ?? 0;
    seen.set(says, nth + 1);
    return [`${says} ${nth}`, row] as const;
  });
}

function Day({ day, rows, names }: { day: string; rows: readonly ActivityRow[]; names: ReadonlyMap<string, string> }) {
  const heading = useId();
  return (
    <section>
      <h3 id={heading}>{day}</h3>
      <ul className="activity-list" aria-labelledby={heading}>
        {keyed(rows).map(([key, row]) => (
          <Line key={key} row={row} device={row.device === undefined ? undefined : names.get(row.device)} />
        ))}
      </ul>
    </section>
  );
}

function Line({ row, device }: { row: ActivityRow; device: string | undefined }) {
  return (
    <li>
      <p>
        {row.client === "cli" ? <code>klyro {row.action}</code> : actionWords(row.action)}
        {row.subject !== undefined && (
          <>
            {" "}
            <code>{row.subject}</code>
          </>
        )}
      </p>
      <p className="muted small">
        <time dateTime={row.at}>{timeOf(row.at)}</time> · {CLIENT_WORDS[row.client]}
        {device !== undefined && ` · ${device}`}
        {row.signed && (
          <>
            {" "}
            <Badge tone="good">Signed</Badge>
          </>
        )}
        {!row.ok && (
          <>
            {" "}
            <Badge tone="bad">Failed or incomplete</Badge>
          </>
        )}
      </p>
    </li>
  );
}
