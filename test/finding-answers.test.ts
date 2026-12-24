import { describe, expect, it } from "vitest";
import type { Decision } from "../src/decisions/model.js";
import { askedAgainLead, askedSeverity, findingFact, lostAskAgain, newestAnswer, severityRose, standingOf } from "../src/pipeline/finding-answers.js";
import { type FindingSeverity, SEVERITIES } from "../src/pipeline/reviewer-state.js";

const BEE = "@klyro-worker-bee";
const FINDING = { findingId: "9k2m", mention: BEE };
const TAGS = ["aaaaaaaaaa", "bbbbbbbbbb", "cccccccccc"] as const;
const time = (minute: number) => new Date(Date.UTC(2026, 11, 10, 12, minute)).toISOString();

interface Asked {
  finding?: string;
  mention?: string;
  tag?: string;
  posted?: number;
  /** The option and the minute it was answered. */
  answer?: readonly [string, number];
  withdrawn?: "clerk" | "owner";
  severity?: string;
  facts?: string[];
  session?: string;
}
const asked = (a: Asked = {}): Decision =>
  ({
    status: a.withdrawn !== undefined ? "withdrawn" : a.answer !== undefined ? "answered" : "open",
    postedAt: time(a.posted ?? 0),
    ...(a.answer !== undefined ? { answer: { chosen: a.answer[0], note: "", at: time(a.answer[1]), by: "page" } } : {}),
    ...(a.withdrawn !== undefined ? { withdrawn: { reason: "r", at: time(50), ...(a.withdrawn === "clerk" ? { by: "clerk" } : {}) } } : {}),
    posted: {
      id: `finding-${a.finding ?? "9k2m"}-${a.tag ?? TAGS[0]}`,
      session: a.session ?? "clerk",
      kind: "approval",
      evidence: [findingFact("9k2m", (a.severity ?? "medium") as FindingSeverity, "at src/a.ts"), ...(a.facts ?? [])].map((fact) => ({ fact, source: "s" })),
      options: [{ id: "accept", label: "l", effect: `Klyro's clerk posts \`${a.mention ?? BEE} accept 9k2m ...\` on o/r#9`, example: "e" }],
    },
  }) as unknown as Decision;

describe("newestAnswer", () => {
  it("takes the latest answer, whatever order the questions were posted in", () => {
    const first = asked({ posted: 1, answer: ["accept", 9] });
    const second = asked({ posted: 2, answer: ["fix", 5], tag: TAGS[1] });
    expect(newestAnswer([first, second], FINDING)).toBe(first);
    expect(newestAnswer([second, first], FINDING)).toBe(first);
  });

  it("takes the later posted of two answers of the same moment", () => {
    const first = asked({ posted: 1, answer: ["accept", 9] });
    const second = asked({ posted: 2, answer: ["fix", 9], tag: TAGS[1] });
    expect(newestAnswer([second, first], FINDING)).toBe(second);
  });

  it("leaves out open and withdrawn questions, another finding, another reviewer and a decision a session posted", () => {
    const own = asked({ answer: ["fix", 1] });
    const others = [
      asked({ tag: TAGS[1] }),
      asked({ tag: TAGS[1], answer: ["accept", 9], withdrawn: "owner" }),
      asked({ tag: TAGS[1], answer: ["accept", 9], finding: "zzz" }),
      asked({ tag: TAGS[1], answer: ["accept", 9], mention: "@other-bee" }),
      asked({ tag: TAGS[1], answer: ["accept", 9], session: "m1" }),
    ];
    expect(newestAnswer([own, ...others], FINDING)).toBe(own);
    expect(newestAnswer(others, FINDING)).toBeUndefined();
  });
});

describe("severityRose", () => {
  it.each<[FindingSeverity | undefined, FindingSeverity, boolean]>([
    ["medium", "high", true],
    ["medium", "medium", false],
    ["medium", "low", false],
    ["none", "low", true],
    ["critical", "high", false],
    ["medium", "unknown", true],
    ["unknown", "low", true],
    ["unknown", "unknown", false],
    [undefined, "low", true],
    [undefined, "unknown", true],
  ])("from %s to %s is %s", (old, now, rose) => {
    expect(severityRose(old, now)).toBe(rose);
  });

  it("reads the old one back from the fact the question is written with, and only a word of the set", () => {
    // Questions already on disk have this wording.
    expect(findingFact("9k2m", "high", "at src/a.ts")).toBe("Finding 9k2m, severity high, at src/a.ts");
    for (const severity of [...SEVERITIES, "unknown"] as const) expect(askedSeverity(asked({ severity }))).toBe(severity);
    expect(askedSeverity(asked({ severity: "urgent" }))).toBeUndefined();
  });
});

describe("standingOf", () => {
  const fix = asked({ answer: ["fix", 1] });

  it("lets only a signed fix at a severity that did not rise stand", () => {
    expect(standingOf(fix, true, "medium")).toEqual({ kind: "stands", decision: fix });
    expect(standingOf(fix, false, "medium")).toEqual({ kind: "ask" });
    expect(standingOf(undefined, false, "medium")).toEqual({ kind: "ask" });
    expect(standingOf(asked({ answer: ["accept", 1] }), true, "medium")).toEqual({ kind: "ask" });
  });

  it("asks with the decision and both severities when it rose", () => {
    const again = (old: string, now: string) => `The owner answered "fix" in ${fix.posted.id}; the severity was ${old} and is now ${now}`;
    expect(standingOf(fix, true, "high")).toEqual({ kind: "ask", again: again("medium", "high") });
    expect(standingOf(asked({ answer: ["fix", 1], severity: "urgent" }), true, "low")).toEqual({ kind: "ask", again: again("not readable", "low") });
  });
});

describe("lostAskAgain", () => {
  const fix = asked({ answer: ["fix", 1] });
  const reason = `${askedAgainLead(fix.posted.id)}"x"`;

  it("finds the newest question asked again about this answer that the clerk took back unanswered", () => {
    const older = asked({ tag: TAGS[1], withdrawn: "clerk", facts: [reason] });
    const newer = asked({ tag: TAGS[2], withdrawn: "clerk", facts: [reason] });
    expect(lostAskAgain([fix, older, newer], FINDING, fix)).toBe(newer);
  });

  it("names none when the owner withdrew the newest one", () => {
    const lost = asked({ tag: TAGS[1], posted: 2, withdrawn: "clerk", facts: [reason] });
    const takenBack = asked({ tag: TAGS[2], posted: 3, withdrawn: "owner", facts: [reason] });
    expect(lostAskAgain([fix, lost, takenBack], FINDING, fix)).toBeUndefined();
    expect(lostAskAgain([takenBack, lost, fix], FINDING, fix)).toBeUndefined();
  });

  it.each<[string, Asked]>([
    ["the owner withdrew", { withdrawn: "owner", facts: [reason] }],
    ["is still open", { facts: [reason] }],
    ["was answered before it was withdrawn", { withdrawn: "clerk", answer: ["fix", 2], facts: [reason] }],
    ["the clerk asked because the severity rose", { withdrawn: "clerk", facts: [`The owner answered "fix" in ${fix.posted.id}; the severity was low and is now high`] }],
    ["follows another answer", { withdrawn: "clerk", facts: [`${askedAgainLead("finding-9k2m-dddddddddd")}"x"`] }],
    ["is about another reviewer's finding", { withdrawn: "clerk", mention: "@other-bee", facts: [reason] }],
  ])("does not name one that %s", (_, question) => {
    expect(lostAskAgain([fix, asked({ tag: TAGS[1], ...question })], FINDING, fix)).toBeUndefined();
  });
});
