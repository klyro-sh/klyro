import type { ActivityClient, LoggedChange, SettingsHistoryEntry } from "../../../../src/web/shared-admin";
import { CLIENT_WORDS } from "../../../../src/web/shared-activity";
import type { SelectOption } from "../../components";
import { trackOptions } from "../../track-choices";
import type { TrackNames } from "../../track-names";
import { type AreaId, areaOf, AREAS } from "./areas";
import { changeWords, loosens, promptName, type ReadCommand, readCommand, same, type SettingName, settingName, setWords, writtenValue } from "./history-words";

/**
 * How Settings > History finds a change: which changes fold into one row, what
 * a row says, and which rows the filters and the search keep. A line is data
 * that another program may have written, so its text is only compared as text.
 */

type NameOf = TrackNames["nameOf"];
/** One or more, the newest first. */
type Lines<Line> = readonly [Line, ...Line[]];
type ChangedEntry = SettingsHistoryEntry & { readonly change: LoggedChange };

const CLIENTS: Readonly<Record<SettingsHistoryEntry["by"], ActivityClient>> = { page: "local-browser", remote: "remote-browser", cli: "cli" };
const isChanged = (entry: SettingsHistoryEntry): entry is ChangedEntry => entry.change !== undefined;
const lower = (text: string) => text.toLowerCase();

/** What a line's command says, where the line does not hold the change. */
const commandOf = ({ change, command }: SettingsHistoryEntry): ReadCommand | undefined => (change === undefined ? readCommand(command) : undefined);

/** The setting and the track a line is about, from its change or else its command; undefined where it names no setting. */
function placeOf(change: LoggedChange | undefined, read: ReadCommand | undefined): { readonly setting: string; readonly track?: string } | undefined {
  return change ?? (read?.kind === "set" ? read : undefined);
}

// ---- Folding ----

/** The longest time between two changes of one row. */
const FOLD_MS = 10 * 60_000;

const dayIn = (at: string) => new Date(at).toDateString();
const near = (a: string, b: string) => dayIn(a) === dayIn(b) && Math.abs(Date.parse(a) - Date.parse(b)) <= FOLD_MS;

/** The lines of each row, from the log's lines, newest first: changes of one setting shortly after each other are one row, where the newest of them stood. */
export function foldChanges(entries: readonly SettingsHistoryEntry[]): ReadonlyArray<Lines<SettingsHistoryEntry>> {
  const rows: Array<[SettingsHistoryEntry, ...SettingsHistoryEntry[]]> = [];
  /** The row that an older change of each setting may still join, with its oldest line so far. */
  const open = new Map<string, { readonly row: SettingsHistoryEntry[]; oldest: SettingsHistoryEntry }>();
  for (const entry of entries) {
    const place = placeOf(entry.change, commandOf(entry));
    const key = place && JSON.stringify([place.setting, place.track === undefined ? null : lower(place.track)]);
    const joins = key === undefined ? undefined : open.get(key);
    if (joins !== undefined && isChanged(entry) && joins.oldest.by === entry.by && near(joins.oldest.at, entry.at)) {
      joins.row.push(entry);
      joins.oldest = entry;
      continue;
    }
    const row: [SettingsHistoryEntry] = [entry];
    rows.push(row);
    if (key === undefined) continue;
    if (isChanged(entry)) open.set(key, { row, oldest: entry });
    else open.delete(key);
  }
  return rows;
}

/** What a folded row says of all its changes. */
export interface FoldSaid {
  readonly what: string;
  /** Whether it loosens a safety check as it stands, or only did between two of its changes. */
  readonly loosened?: "now" | "between";
}

/** What the changes of one row did together, newest first. */
export function foldSaid(changes: Lines<LoggedChange>): FoldSaid {
  const [newest] = changes;
  const oldest = changes.at(-1) ?? newest;
  const whole: LoggedChange = { setting: newest.setting, before: oldest.before, after: newest.after };
  const back = same(whole.before, whole.after) && changes.some(({ before, after }) => !same(before, whole.after) || !same(after, whole.after));
  const what = back ? `Back to ${writtenValue(whole.setting, whole.after) ?? "the same value"} after ${changes.length} changes` : changeWords(whole);
  if (loosens(whole) || loosens(newest)) return { what, loosened: "now" };
  return changes.some(loosens) ? { what, loosened: "between" } : { what };
}

// ---- What a line says ----

/** What a row says of its line: the setting where there is one, what happened to it, and what else to know. */
export interface Said {
  readonly setting?: SettingName;
  readonly what: string;
  /** `what` is a command. */
  readonly code?: true;
  /** What More is about, for a screen reader. */
  readonly about: string;
  readonly looser?: boolean;
  /** A line of the row's own. The log line's note is always under More; only a prompt's row shows it too, since it is all that says what changed. */
  readonly note?: string | undefined;
}

function saidOf({ change, command, note }: SettingsHistoryEntry, read: ReadCommand | undefined, nameOf: NameOf): Said {
  if (change !== undefined) {
    const setting = settingName(change.setting, change.track, nameOf);
    return { setting, what: changeWords(change), about: setting.name, looser: loosens(change) };
  }
  switch (read?.kind) {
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
    default:
      return { what: command, code: true, about: "this change" };
  }
}

/** The part of Settings a line belongs to; "other" for what no area shows. */
export type HistoryArea = AreaId | "other";

function areaIn(setting: SettingName | undefined, key: string | undefined, read: ReadCommand | undefined): HistoryArea {
  if (read?.kind === "prompt") return "roles";
  if (key === "track.name") return "tracks";
  return (setting?.row && areaOf(setting.row.key)) ?? "other";
}

/** A line of the log, with what its row says and what finds it. */
export interface HistoryLine {
  readonly entry: SettingsHistoryEntry;
  readonly said: Said;
  readonly area: HistoryArea;
  readonly track?: string | undefined;
  readonly client: ActivityClient;
  /** All the search looks in, in lower case. */
  readonly text: string;
}

/** A row of the page. */
export interface HistoryRow {
  /** The time of its newest line, whose day it stands under. */
  readonly at: string;
  readonly lines: Lines<HistoryLine>;
  /** What its changes did together, where it folds several. */
  readonly fold?: FoldSaid;
}

/** Reads a line; `folded` is what the row that folds it says, which finds each of its lines too. */
export function readLine(entry: SettingsHistoryEntry, nameOf: NameOf, folded?: string): HistoryLine {
  const { change, command, note, by } = entry;
  const read = commandOf(entry);
  const said = saidOf(entry, read, nameOf);
  const place = placeOf(change, read);
  const texts = [said.setting?.name, place?.setting, place?.track, command, note, JSON.stringify(change?.before), JSON.stringify(change?.after), said.what, folded];
  return {
    entry,
    said,
    area: areaIn(said.setting, place?.setting, read),
    track: place?.track,
    client: CLIENTS[by],
    text: lower(texts.filter((text) => text !== undefined).join("\n")),
  };
}

export function readRow(entries: Lines<SettingsHistoryEntry>, nameOf: NameOf): HistoryRow {
  const [newest, ...older] = entries;
  const [change, ...before] = entries.flatMap((entry) => entry.change ?? []);
  const fold = change === undefined || before.length === 0 ? undefined : foldSaid([change, ...before]);
  const read = (entry: SettingsHistoryEntry) => readLine(entry, nameOf, fold?.what);
  return { at: newest.at, lines: [read(newest), ...older.map(read)], ...(fold === undefined ? {} : { fold }) };
}

// ---- The filters ----

/** What is picked and typed; an empty part asks for any. */
export interface HistoryFilters {
  readonly area: string;
  readonly track: string;
  readonly client: string;
  readonly search: string;
}
export const NO_FILTERS: HistoryFilters = { area: "", track: "", client: "", search: "" };

const wordsOf = (search: string): string[] => lower(search).split(/\s+/).filter((word) => word !== "");

/** What the filters ask for, the same text for the same question; undefined when they ask for nothing. */
export function askedFor({ area, track, client, search }: HistoryFilters): string | undefined {
  const words = wordsOf(search);
  return area === "" && track === "" && client === "" && words.length === 0 ? undefined : JSON.stringify([area, track, client, words]);
}

/** The rows with a line that every filter takes, each whole. */
export function matching(rows: readonly HistoryRow[], { area, track, client, search }: HistoryFilters): readonly HistoryRow[] {
  const words = wordsOf(search);
  const takes = (line: HistoryLine) =>
    (area === "" || line.area === area) &&
    (track === "" || (line.track !== undefined && lower(line.track) === lower(track))) &&
    (client === "" || line.client === client) &&
    words.every((word) => line.text.includes(word));
  return rows.filter(({ lines }) => lines.some(takes));
}

const AREA_CHOICES: readonly SelectOption[] = [...AREAS.map(({ id, label }) => ({ value: id, label })), { value: "other", label: "Other" }];
const CLIENT_CHOICES: readonly SelectOption[] = Object.entries(CLIENT_WORDS).map(([value, label]) => ({ value, label }));

/** What each select offers: what the lines have, and what is picked, which a later read may no longer have. */
export function choicesOf(rows: readonly HistoryRow[], picked: HistoryFilters, names: TrackNames) {
  const lines = rows.flatMap((row) => row.lines);
  const areas = new Set<string>([picked.area, ...lines.map((line) => line.area)]);
  const clients = new Set<string>([picked.client, ...lines.map((line) => line.client)]);
  const tracks = [picked.track, ...lines.map((line) => line.track)].filter((track): track is string => track !== undefined && track !== "");
  return {
    areas: [{ value: "", label: "All areas" }, ...AREA_CHOICES.filter(({ value }) => areas.has(value))],
    tracks: [{ value: "", label: "All tracks" }, ...trackOptions(tracks, names)],
    clients: [{ value: "", label: "Anywhere" }, ...CLIENT_CHOICES.filter(({ value }) => clients.has(value))],
  };
}
