import { describe, expect, it } from "vitest";
import type { TicketCard } from "../../../../src/web/shared";
import { type Match, matchPull, matchTicket, wordsOf } from "./search";

const TRACK = "Portal redesign";
const ticket = (ref: string, title: string, pull?: string): Pick<TicketCard, "ref" | "title" | "related"> => ({
  ref,
  title,
  ...(pull !== undefined ? { related: [{ kind: "change" as const, label: pull, href: "https://github.com/o/r/pull/1" }] } : {}),
});
const board = ticket("klyro-sh/klyro#976", "Search the Board", "klyro-sh/klyro#978");
const linear = ticket("linear:acme:klyro-sh/klyro:APP-123", "Move the menu", "klyro-sh/klyro#55");
const search = (typed: string, card = board, track = TRACK) => matchTicket(wordsOf(typed), card, track);

describe("a ticket", () => {
  const cases: ReadonlyArray<readonly [string, Match | undefined]> = [
    ["978", "exact"],
    ["#978", "exact"],
    ["976", "exact"],
    ["97", "part"],
    ["#97", "part"],
    ["78", undefined],
    ["9780", undefined],
    ["klyro#978", "exact"],
    ["klyro#97", "part"],
    ["klyr#978", undefined],
    ["Klyro-SH/KLYRO#978", "exact"],
    ["klyro-sh/klyro#976", "exact"],
    ["other#978", undefined],
    ["other/klyro#978", undefined],
    ["klyro-sh/other#978", undefined],
    ["https://github.com/klyro-sh/klyro/issues/978", "exact"],
    ["https://github.com/klyro-sh/klyro/pull/976", "exact"],
    ["https://github.com/Klyro-sh/Klyro/pull/978/files?w=1#diff", "exact"],
    ["https://github.com/klyro-sh/klyro/pull/97", undefined],
    ["https://github.com/klyro-sh/other/pull/978", undefined],
    ["https://example.com/klyro-sh/klyro/pull/978", undefined],
    ["  BOARD  ", "part"],
    ["board redesign", "part"],
    ["redesign\t978", "exact"],
    ["board nothing", undefined],
    ["app-123", undefined],
  ];
  it.each(cases)("for %j is %s", (typed, match) => {
    expect(search(typed)).toBe(match);
  });

  it("is not found by the end of its number, nor by the number of an older pull request", () => {
    expect(search("978", ticket("o/r#1978", "T"))).toBeUndefined();
    expect(search("978", ticket("o/r#9781", "T"))).toBe("part");
  });

  it("is found by its title and track alone when its ref cannot be read", () => {
    const odd = ticket("nonsense", "Odd one", "o/r#978");
    expect([search("978", odd), search("odd portal", odd)]).toEqual([undefined, "part"]);
  });

  it.each(["octo/app#5", "app#5", "Octo/App#5", "https://github.com/octo/app/issues/5", "octo/app#6", "https://github.com/Octo/App/pull/6"])("is found by %s when its refs hold capitals", (typed) => {
    expect(search(typed, ticket("Octo/App#5", "T", "Octo/App#6"))).toBe("exact");
  });

  it.each(["", " ", " \t\n "])("is not searched for %j", (typed) => {
    expect(wordsOf(typed)).toEqual([]);
    expect(search(typed)).toBeUndefined();
  });

  it.each([".*", "(", "\\", "[a-z]+", "$"])("holds the characters %s or is not found", (typed) => {
    expect(search(typed)).toBeUndefined();
    expect(search(typed, ticket("o/r#1", `Why ${typed} breaks`))).toBe("part");
  });
});

describe("a Linear ticket", () => {
  const cases: ReadonlyArray<readonly [string, Match | undefined]> = [
    ["app-123", "exact"],
    ["APP-123", "exact"],
    ["app-12", "part"],
    ["pp-123", undefined],
    ["app-1234", undefined],
    ["123", "exact"],
    ["12", "part"],
    ["55", "exact"],
    ["klyro#55", "exact"],
    // Its number is of its team, not of the repository.
    ["klyro#123", undefined],
    ["https://linear.app/acme/issue/APP-123", "exact"],
    ["https://linear.app/acme/issue/app-123/move-the-menu?x=1", "exact"],
    ["https://linear.app/acme/issue/APP-12", undefined],
    ["https://linear.app/other/issue/APP-123", undefined],
  ];
  it.each(cases)("for %j is %s", (typed, match) => {
    expect(search(typed, linear)).toBe(match);
  });
});

describe("a pull request of the triage", () => {
  const cases: ReadonlyArray<readonly [string, Match | undefined]> = [
    ["1009", "exact"],
    ["10", "part"],
    ["klyro#1009", "exact"],
    ["https://github.com/klyro-sh/klyro/pull/1009", "exact"],
    ["triage flaky", "part"],
    ["portal", undefined],
  ];
  it.each(cases)("for %j is %s", (typed, match) => {
    expect(matchPull(wordsOf(typed), { ref: "klyro-sh/klyro#1009", title: "Fix a flaky test" })).toBe(match);
  });

  it.each(["octo/app#6", "App#6", "https://github.com/octo/app/pull/6"])("is found by %s when its ref holds capitals", (typed) => {
    expect(matchPull(wordsOf(typed), { ref: "Octo/App#6", title: "T" })).toBe("exact");
  });

  it("is found by the ref that its card shows in place of a title", () => {
    expect(matchPull(wordsOf("klyro-sh/kl"), { ref: "klyro-sh/klyro#1009" })).toBe("part");
  });
});
