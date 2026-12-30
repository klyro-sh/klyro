import { type DayPlace, dayOf } from "./day";

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The time of day, in the browser's language and time zone unless `dayPlace` names others. */
export const timeOf = (at: string, dayPlace: DayPlace = {}) => new Date(at).toLocaleTimeString(dayPlace.locale, { hour: "2-digit", minute: "2-digit", timeZone: dayPlace.timeZone });

/** The rows under each day of the browser's time zone, in the order they came. */
export function byDay<Row extends { readonly at: string }>(rows: readonly Row[]): ReadonlyArray<readonly [day: string, rows: readonly Row[]]> {
  const now = new Date();
  const days = new Map<string, Row[]>();
  for (const row of rows) {
    const day = capital(dayOf(row.at, now));
    const listed = days.get(day);
    if (listed === undefined) days.set(day, [row]);
    else listed.push(row);
  }
  return [...days];
}

/** Each row with a key of what it says, so React keeps a line as itself when newer ones arrive; a number only tells equal ones apart. */
export function keyed<Row>(rows: readonly Row[], says: (row: Row) => unknown): ReadonlyArray<readonly [key: string, row: Row]> {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const text = JSON.stringify(says(row));
    const nth = seen.get(text) ?? 0;
    seen.set(text, nth + 1);
    return [`${text} ${nth}`, row] as const;
  });
}
