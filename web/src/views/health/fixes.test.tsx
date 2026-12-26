import { describe, expect, it } from "vitest";
import { STALL_FIX_ACTIONS, STALL_FIX_CAUSES, STALL_FIX_OUTCOMES, type StallFixAction, type StallFixCause, type StallFixRow } from "../../../../src/web/shared-admin";
import { FIX_STATE_WORDS, fixRows, fixSummary } from "./fixes";

const NOW = Date.parse("2026-12-26T12:00:00.000Z");
const SESSION = "klyro-worker-o-r-2";
const HOUR = 60 * 60_000;

/** An entry of the log, `minutesAgo` before NOW: a pending review message unless told otherwise. */
const entry = (minutesAgo: number, over: Partial<StallFixRow> = {}): StallFixRow => ({
  at: new Date(NOW - minutesAgo * 60_000).toISOString(),
  session: SESSION,
  track: "o/r#1",
  ticket: "o/r#2",
  cause: "review-finding",
  action: "message",
  what: "sent it",
  outcome: "pending",
  ...over,
});
const review = (minutesAgo: number, head: string, over: Partial<StallFixRow> = {}) => entry(minutesAgo, { pr: "o/r#9", head, ...over });
const apiError = (minutesAgo: number, head: string, over: Partial<StallFixRow> = {}) => entry(minutesAgo, { cause: "api-error", action: "restart", head, ...over });
const report = { action: "report", outcome: "reported" } as const;
const short = (minutesAgo: number, over: Partial<StallFixRow> = {}): StallFixRow => {
  const { ticket: _, ...rest } = entry(minutesAgo, { session: "klyro-manager-o-r-1", cause: "ready-short", ...report, ...over });
  return rest;
};
const words = (fixes: readonly StallFixRow[]) => fixRows(fixes).map((r) => [FIX_STATE_WORDS[r.state].word, r.entries.length]);
const sentences = (fixes: readonly StallFixRow[]) => fixRows(fixes).map((r) => r.sentence);

describe("one row per stall", () => {
  it("joins a message and the report on the same head, solved once the message cleared", () => {
    const told = review(5, "a", report);
    expect(words([told, review(5, "a")])).toEqual([["Waiting", 2]]);
    expect(words([told, review(5, "a", { outcome: "cleared" })])).toEqual([["Solved", 2]]);
  });

  it("joins every head of one pull request, and follows the raise", () => {
    const on = (raise: StallFixRow["outcome"]) => [
      review(10, "d", report),
      review(20, "c", { action: "raise", outcome: raise, count: 2 }),
      review(30, "b", { outcome: "not-cleared" }),
      review(40, "a", { outcome: "not-cleared" }),
    ];
    expect(words(on("raised"))).toEqual([["Not solved", 4]]);
    expect(words(on("cleared"))).toEqual([["Solved", 4]]);
    expect(sentences(on("raised"))[0]).not.toContain("2 times");
  });

  it("keeps two pull requests and two sessions apart", () => {
    expect(fixRows([review(1, "a"), review(2, "a", { pr: "o/r#10" }), review(3, "a", { session: "klyro-worker-o-r-3" })])).toHaveLength(3);
  });

  it("joins a restart and the raise after it on one head, and keeps two runs of errors apart", () => {
    const raise = { action: "raise", outcome: "raised", count: 1 } as const;
    expect(words([apiError(5, "100", raise), apiError(20, "100", { outcome: "not-cleared" })])).toEqual([["Not solved", 2]]);
    expect(fixRows([apiError(5, "200"), apiError(20, "100", { outcome: "cleared" })])).toHaveLength(2);
  });

  it("joins the reports of one short track and counts them", () => {
    const rows = fixRows([1, 2, 3, 4, 5].map((n) => short(n)));
    expect(rows.map((r) => r.sentence)).toEqual(["The track had too few tickets ready to start, so Klyro told its manager 5 times."]);
    expect(rows[0]?.newest.at).toBe(short(1).at);
    expect(fixRows([short(1), short(2, { track: "o/r#50" })])).toHaveLength(2);
  });

  it("gives each entry with no head a row and a key of its own, also at one time", () => {
    const unsent = entry(5, { cause: "unsent-prompt", ...report });
    const rows = fixRows([unsent, unsent, { ...unsent, at: entry(9).at }]);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.key)).size).toBe(3);
  });

  it("keeps a row's key when a newer entry joins it", () => {
    const first = fixRows([review(20, "a")])[0]?.key;
    expect(fixRows([review(5, "b"), review(20, "a")]).map((r) => r.key)).toEqual([first]);
  });

  it("keeps the server's order for entries of one time", () => {
    const at = [review(5, "a", { action: "raise", outcome: "cleared", what: "second" }), review(5, "a", { action: "raise", outcome: "raised", what: "first" })];
    expect(fixRows(at)[0]?.entries.map((e) => e.what)).toEqual(["second", "first"]);
    expect(words(at)).toEqual([["Solved", 2]]);
  });
});

it("puts what is not solved first, then what waits, then the rest, each newest first", () => {
  const one = (minutesAgo: number, outcome: StallFixRow["outcome"]) => apiError(minutesAgo, String(minutesAgo), { outcome });
  const rows = fixRows([one(1, "cleared"), one(2, "pending"), one(3, "not-cleared"), one(4, "ended"), one(5, "pending"), one(6, "not-cleared")]);
  expect(rows.map((r) => r.newest.head)).toEqual(["3", "6", "2", "5", "1", "4"]);
});

it("words each outcome", () => {
  const wordOf = (outcome: StallFixRow["outcome"]) => words([apiError(1, "1", { outcome })])[0]?.[0];
  expect(STALL_FIX_OUTCOMES.map((o) => [o, wordOf(o)])).toEqual([
    ["pending", "Waiting"],
    ["cleared", "Solved"],
    ["not-cleared", "Not solved"],
    ["raised", "Not solved"],
    ["ended", "Session ended"],
    ["reported", "Manager told"],
  ]);
});

describe("the sentence", () => {
  // The eight pairs of cause and action the watchdog logs.
  it.each<[string, StallFixRow[], string]>([
    ["a review message", [review(1, "a")], "The worker had not acted on the review of its pull request, so Klyro sent it a message."],
    ["a review report", [review(1, "a", report)], "The worker had not acted on the review of its pull request, so Klyro told its manager."],
    ["a review raise", [review(1, "a", { action: "raise", count: 2 })], "The worker had not acted on the review of its pull request, so Klyro left it to its manager."],
    ["a restart", [apiError(1, "1")], "The worker stopped on an error of the AI service, so Klyro restarted it with its conversation."],
    ["a raise after restarts", [apiError(1, "1", { action: "raise", count: 1 })], "The worker stopped on an error of the AI service, so Klyro left it to its manager."],
    ["an unsent line", [entry(1, { cause: "unsent-prompt", ...report })], "A line was typed to the session and not sent, so Klyro told its manager."],
    ["a short track", [short(1)], "The track had too few tickets ready to start, so Klyro told its manager."],
    ["a compaction", [entry(1, { cause: "unclassified", head: "1" })], "The worker's conversation was almost full, so Klyro had it summarised."],
    ["a raise with no restart", [apiError(1, "1", { action: "raise" })], "The worker stopped on an error of the AI service, and Klyro could not restart it, so its manager decides."],
    ["a message and a report", [review(1, "a", report), review(1, "a")], "The worker had not acted on the review of its pull request, so Klyro sent it a message and told its manager."],
  ])("of %s", (_name, fixes, sentence) => {
    expect(sentences(fixes)).toEqual([sentence]);
  });

  const pairs = STALL_FIX_CAUSES.flatMap((cause) => STALL_FIX_ACTIONS.map((action): [StallFixCause, StallFixAction] => [cause, action]));
  it.each(pairs)("of %s with %s holds no code name, session or ref", (cause, action) => {
    const [sentence = ""] = sentences([entry(1, { cause, action, pr: "o/r#9", head: "abc" })]);
    expect(sentence).toMatch(/^[A-Z].*\.$/);
    for (const code of STALL_FIX_CAUSES.filter((c) => c.includes("-") || c === "unclassified")) expect(sentence).not.toContain(code);
    expect(sentence).not.toContain("klyro-");
    expect(sentence).not.toContain("#");
  });
});

describe("the summary", () => {
  const one = (minutesAgo: number, over: Partial<StallFixRow> = {}) => apiError(minutesAgo, String(minutesAgo), over);

  it("counts rows, not entries, and leaves out what is zero", () => {
    const rows = fixRows([review(5, "b", { outcome: "cleared" }), review(9, "a", { outcome: "cleared" }), one(60, { outcome: "not-cleared" }), one(61), one(62, { outcome: "ended" }), one(63, { outcome: "ended" }), short(80 * 60)]);
    expect(fixSummary(rows, NOW)).toBe("6 in the last 4 days: 1 not solved, 1 waiting, 1 solved, 1 told to a manager, 2 ended with their session.");
    expect(fixSummary(fixRows([one(1, { outcome: "ended" })]), NOW)).toBe("1 in the last day: 1 ended with its session.");
  });

  it.each([
    [23 * HOUR, "day"],
    [24 * HOUR, "day"],
    [24 * HOUR + 60_000, "2 days"],
  ])("rounds an oldest row of %i ms ago up to %s", (ago, text) => {
    expect(fixSummary(fixRows([one(ago / 60_000)]), NOW)).toBe(`1 in the last ${text}: 1 waiting.`);
  });
});
