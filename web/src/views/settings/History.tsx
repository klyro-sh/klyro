import { type ReactNode, useContext, useId } from "react";
import { CLIENT_WORDS } from "../../../../src/web/shared-activity";
import type { ActivityClient, SettingsHistoryEntry, SettingsHistoryView } from "../../../../src/web/shared-admin";
import { settingHelp } from "../../../../src/web/shared-settings-help";
import { api } from "../../api";
import { byDay, keyed, timeOf } from "../../by-day";
import { EmptyState, ErrorState, FactList, LoadingState } from "../../components";
import { useTrackNames } from "../../track-names";
import { usePoll } from "../../usePoll";
import { settingHref } from "./areas";
import { changeWords, loosens, promptName, readCommand, type SettingName, settingName, setWords } from "./history-words";
import { SectionHeading } from "./SectionHeading";
import { RowMore, SettingLinks } from "./SettingRow";

const CLIENTS: Readonly<Record<SettingsHistoryEntry["by"], ActivityClient>> = { page: "local-browser", remote: "remote-browser", cli: "cli" };

/** The section stays on the page as the others do; its list is there only while it is `open`, so each opening reads the log. */
export function History({ open }: { open: boolean }) {
  return (
    <section aria-labelledby="changes">
      <SectionHeading id="changes">History</SectionHeading>
      <p className="muted small">
        What each setting was before and after a change. Who changed it, and on which device, is in <a href="/system?tab=activity">Activity</a>.
      </p>
      {open && <Changes />}
    </section>
  );
}

function Changes() {
  // No event reports a new line, so the list reads again every minute, as the Activity tab does.
  const { data, error, reload } = usePoll(() => api<SettingsHistoryView>("/api/admin/settings-history"), 60_000, { on: [], always: true });
  return (
    <>
      {error !== undefined && <ErrorState title="Could not load the history" message={error} onRetry={() => void reload()} />}
      {data === undefined && error === undefined && <LoadingState />}
      {data !== undefined && data.entries.length === 0 && <EmptyState title="No changes yet." />}
      {data !== undefined && byDay(data.entries).map(([day, entries]) => <Day key={day} day={day} entries={entries} />)}
      {data?.more === true && (
        <p className="muted small">
          Only the newest {data.entries.length} changes are shown. Older ones are in <code>settings.log</code>, in Klyro's state folder.
        </p>
      )}
    </>
  );
}

/** What tells a line from another. */
const saysOf = ({ at, command }: SettingsHistoryEntry) => [at, command];

function Day({ day, entries }: { day: string; entries: readonly SettingsHistoryEntry[] }) {
  const heading = useId();
  return (
    <section>
      <h3 id={heading}>{day}</h3>
      <ul className="setting-history" aria-labelledby={heading}>
        {keyed(entries, saysOf).map(([key, entry]) => (
          <Change key={key} entry={entry} />
        ))}
      </ul>
    </section>
  );
}

/** What a row says of its line: the setting where there is one, what happened to it, and what else to know. */
interface Said {
  readonly setting?: SettingName;
  readonly what: ReactNode;
  /** What More is about, for a screen reader. */
  readonly about: string;
  readonly looser?: boolean;
  /** A line of the row's own. The log line's note is always under More; only a prompt's row shows it too, since it is all that says what changed. */
  readonly note?: string | undefined;
}

function saidOf({ change, command, note }: SettingsHistoryEntry, nameOf: (ref: string) => string): Said {
  if (change !== undefined) {
    const setting = settingName(change.setting, change.track, nameOf);
    return { setting, what: changeWords(change), about: setting.name, looser: loosens(change) };
  }
  const read = readCommand(command);
  switch (read.kind) {
    case "set": {
      const setting = settingName(read.setting, read.track, nameOf);
      return { setting, what: setWords(read), about: setting.name, note: "The log has no value from before this change." };
    }
    case "prompt": {
      const name = promptName(read.role);
      return { setting: { name }, what: read.cleared ? "Cleared" : "Changed", about: name, note };
    }
    case "done":
      return { what: read.text, about: read.text };
    case "text":
      return { what: command, about: "this change" };
    case "unknown":
      return { what: <code>{command}</code>, about: "this change" };
  }
}

function Change({ entry }: { entry: SettingsHistoryEntry }) {
  const { setting, what, about, looser, note } = saidOf(entry, useTrackNames().nameOf);
  return (
    <li>
      <div className="setting-text">
        {setting !== undefined && (
          <p className="setting-name">
            <Name {...setting} />
          </p>
        )}
        <p>{what}</p>
        {looser === true && <p className="setting-line setting-looser">Loosens a safety check</p>}
        {note !== undefined && <p className="setting-line">{note}</p>}
        <p className="setting-line">
          <time dateTime={entry.at}>{timeOf(entry.at)}</time> · {CLIENT_WORDS[CLIENTS[entry.by]]}
        </p>
      </div>
      <RowMore about={about}>
        <FactList facts={factsOf(entry)} />
      </RowMore>
    </li>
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
