// What the Board says of a hold (views/now/ticket-state.ts), with a fixed clock, language and time zone.
import { describe, expect, it } from "vitest";
import type { TicketCard, TrackBoard } from "../../src/web/shared";
import type { DayPlace } from "./day";
import { standing, ticketState } from "./views/now/ticket-state";

/** 15:00 on 29 December in Sofia. */
const NOW = Date.parse("2026-12-29T13:00:00Z");
const SOFIA: DayPlace = { locale: "en-GB", timeZone: "Europe/Sofia" };
const REASON = "waits for klyro-sh/klyro#978";

const board: TrackBoard = {
  ref: "o/r#1", title: "t", url: "u", paused: false, requireSignature: false, fresh: true,
  columns: { new: [], ready: [], working: [], review: [], held: [], done: [] },
};
const place = (extra: Partial<TicketCard>) => ({ card: { ref: "o/r#2", title: "T2", url: "u", askBeforeMerge: false, blocked: false, urgent: false, ...extra }, status: "held" as const, board });

describe("a hold with a reason or a time", () => {
  const cases: ReadonlyArray<readonly [string, NonNullable<TicketCard["hold"]>, string]> = [
    ["both", { reason: REASON, until: "2026-12-29T17:14:00Z" }, `On hold: ${REASON}, until 19:14`],
    ["a reason", { reason: REASON }, `On hold: ${REASON}`],
    ["a time", { until: "2026-12-29T17:14:00Z" }, "On hold until 19:14"],
    ["both, passed", { reason: REASON, until: "2026-12-29T12:14:00Z" }, `On hold: ${REASON}, until 14:14 (passed)`],
    ["a time, passed", { until: "2026-12-29T12:14:00Z" }, "On hold until 14:14 (passed)"],
    ["a time that is now", { until: "2026-12-29T13:00:00Z" }, "On hold until 15:00 (passed)"],
    ["a time of the next day in the reader's zone", { until: "2026-12-29T22:14:00Z" }, "On hold until 30 December, 00:14"],
    ["both, another day", { reason: REASON, until: "2026-12-30T17:14:00Z" }, `On hold: ${REASON}, until 30 December, 19:14`],
    ["another year", { until: "2027-01-05T17:14:00Z" }, "On hold until 5 January 2027, 19:14"],
    ["yesterday", { until: "2026-12-28T17:14:00Z" }, "On hold until yesterday, 19:14 (passed)"],
  ];

  it.each(cases)("says %s on the card and in the open ticket", (_name, hold, text) => {
    expect(ticketState(place({ hold }), NOW, SOFIA)).toBe(text);
    expect(standing(place({ hold }), undefined, NOW, SOFIA)).toBe(`${text}.`);
  });

  it("names the blockers after it in the open ticket", () => {
    const hold = { reason: REASON, until: "2026-12-29T17:14:00Z" };
    expect(standing(place({ hold, blockers: { open: ["o/r#8"], unread: 1 } }), undefined, NOW, SOFIA)).toBe(`On hold: ${REASON}, until 19:14. It waits for o/r#8 to close. It also has 1 blocker Klyro cannot read.`);
  });

  it("is not there on a hold without them", () => {
    expect(standing(place({}), undefined, NOW, SOFIA)).toBe("On hold. The board cannot say why.");
  });
});
