/** Where a day is read from: the browser's own language and time zone when left out. */
export interface DayPlace {
  readonly locale?: string | undefined;
  readonly timeZone?: string | undefined;
}

/** The calendar day of `at` in `timeZone`, as a count of days, so two of them can be compared and subtracted. */
function dayNumber(at: Date, timeZone: string | undefined): number {
  const parts = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", { year: "numeric", month: "numeric", day: "numeric", timeZone }).formatToParts(at);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day")) / 86_400_000;
}

/** "18 December 2026" in the reader's language and time zone. */
export function fullDay(at: string, { locale, timeZone }: DayPlace = {}): string {
  return new Date(at).toLocaleDateString(locale, { day: "numeric", month: "long", year: "numeric", timeZone });
}

/** "today", "yesterday", else the day and month in the reader's language and time zone, with the year when it is not this one. */
export function dayOf(at: string, now: Date, place: DayPlace = {}): string {
  const { locale, timeZone } = place;
  const then = new Date(at);
  const [thatDay, today] = [dayNumber(then, timeZone), dayNumber(now, timeZone)];
  if (thatDay === today) return "today";
  if (thatDay === today - 1) return "yesterday";
  const year = (day: number) => new Date(day * 86_400_000).getUTCFullYear();
  if (year(thatDay) !== year(today)) return fullDay(at, place);
  return then.toLocaleDateString(locale, { day: "numeric", month: "long", timeZone });
}
