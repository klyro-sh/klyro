import { describe, expect, it } from "vitest";
import type { FindingRow } from "../../../../src/web/shared-admin";
import { askedFor, choicesOf, countLine, type FindingFilters, findFindings, NO_FILTERS, priorityWords } from "./findings-find";

const AT = "2026-12-23T12:00:00.000Z";
const row = (id: string, extra: Partial<FindingRow> = {}): FindingRow => ({ id, repo: "o/r", priority: "low", where: "src/a.ts:12", what: "a stale comment", seen: 1, firstSeen: AT, lastSeen: AT, tracks: [], ...extra });
const find = (rows: readonly FindingRow[], filters: Partial<FindingFilters> = {}, limit = 100) => findFindings(rows, { ...NO_FILTERS, ...filters }, limit);
const ids = (rows: readonly FindingRow[]) => rows.map((r) => r.id);
const matching = (rows: readonly FindingRow[], filters: Partial<FindingFilters>) => ids(find(rows, filters).matching);
const groups = (rows: readonly FindingRow[], limit?: number) => find(rows, {}, limit).shown.map((g) => [g.repo, g.path, ids(g.rows)]);

describe("the groups", () => {
  it("stand where their first finding stands, with their findings in the order sent", () => {
    const rows = [row("1", { where: "b.ts:3" }), row("2", { where: "a.ts" }), row("3", { where: "b.ts" }), row("4", { where: "a.ts:12", priority: "lowest" }), row("5", { where: "c.ts", priority: "lowest" })];
    expect(groups(rows)).toEqual([
      ["o/r", "b.ts", ["1", "3"]],
      ["o/r", "a.ts", ["2", "4"]],
      ["o/r", "c.ts", ["5"]],
    ]);
    expect(ids(find(rows).matching)).toEqual(["1", "3", "2", "4", "5"]);
  });

  it("are of one repo each, and take only a last number off a path", () => {
    expect(groups([row("1", { where: "a.ts" }), row("2", { where: "a.ts", repo: "o/s" }), row("3", { where: "a.ts:1:2" }), row("4", { where: "a.ts:x" })])).toEqual([
      ["o/r", "a.ts", ["1"]],
      ["o/s", "a.ts", ["2"]],
      ["o/r", "a.ts:1", ["3"]],
      ["o/r", "a.ts:x", ["4"]],
    ]);
  });

  it("are cut by the limit, which counts findings, and all that match are still told", () => {
    const rows = [row("1", { where: "b.ts" }), row("2", { where: "a.ts" }), row("3", { where: "b.ts" }), row("4", { where: "b.ts" })];
    expect(groups(rows, 2)).toEqual([["o/r", "b.ts", ["1", "3"]]]);
    expect(groups(rows, 4)).toEqual([
      ["o/r", "b.ts", ["1", "3", "4"]],
      ["o/r", "a.ts", ["2"]],
    ]);
    expect(find(rows, {}, 2).matching).toHaveLength(4);
  });
});

describe("the filters", () => {
  const rows = [
    row("N-1", { what: "The Retry is stale" }),
    row("N-2", { repo: "o/s", where: "src/B.ts:7", priority: "unrated" }),
    row("N-3", { repo: "o/s", what: "slow (a+)+$ query", priority: "lowest" }),
    row("N-4", { where: "src/a.ts:120", priority: "unrated" }),
  ];

  it.each<[string, Partial<FindingFilters>, string[]]>([
    ["nothing", {}, ["N-1", "N-4", "N-2", "N-3"]],
    ["a repo", { repo: "o/s" }, ["N-2", "N-3"]],
    ["a priority", { priority: "unrated" }, ["N-2", "N-4"]],
    ["a repo and a priority", { repo: "o/s", priority: "unrated" }, ["N-2"]],
    ["a priority and a search", { priority: "unrated", search: "a.ts" }, ["N-4"]],
    ["two words of different fields, in any order", { search: "a.ts  stale n-1" }, ["N-1"]],
    ["two words of which one is nowhere", { search: "retry nowhere" }, []],
    ["capitals", { search: "RETRY" }, ["N-1"]],
    ["a word in capitals in the finding", { search: "b.ts" }, ["N-2"]],
    ["a place with its line", { search: "a.ts:12" }, ["N-1", "N-4", "N-3"]],
    ["the repo", { search: "o/s" }, ["N-2", "N-3"]],
    ["the id", { search: "n-4" }, ["N-4"]],
    ["a pattern, as plain text", { search: "(a+)+$" }, ["N-3"]],
    ["only spaces", { search: "  " }, ["N-1", "N-4", "N-2", "N-3"]],
  ])("take %s", (_name, filters, expected) => {
    expect(matching(rows, filters)).toEqual(expected);
  });

  it("are the same question for the same words, and none when empty", () => {
    expect(askedFor({ ...NO_FILTERS, search: " " })).toBeUndefined();
    expect(askedFor({ ...NO_FILTERS, search: "A  b " })).toBe(askedFor({ ...NO_FILTERS, search: "a b" }));
    expect(askedFor({ ...NO_FILTERS, repo: "o/r" })).not.toBe(askedFor({ ...NO_FILTERS, repo: "o/s" }));
  });
});

describe("the choices", () => {
  const rows = [row("1", { repo: "o/s", priority: "lowest" }), row("2", { repo: "o/s" }), row("3"), row("4", { priority: "odd" }), row("5", { priority: "unrated" })];
  const labels = (picked: Partial<FindingFilters> = {}) => {
    const { repos, priorities } = choicesOf(rows, { ...NO_FILTERS, ...picked });
    return { repos: repos.map((o) => o.label), priorities: priorities.map((o) => o.label) };
  };
  const all = { repos: ["All repos (5)", "o/r (3)", "o/s (2)"], priorities: ["All priorities (5)", "Low (2)", "Not rated (1)", "Lowest (1)", "odd (1)"] };

  it("have the number of open findings, whatever the other filters are", () => {
    expect(labels()).toEqual(all);
    expect(labels({ repo: "o/s", priority: "low", search: "nothing" })).toEqual(all);
  });

  it("keep a chosen repo and a chosen priority that are gone", () => {
    expect(labels({ repo: "o/a" }).repos).toEqual(["All repos (5)", "o/a (0)", "o/r (3)", "o/s (2)"]);
    const { priorities } = choicesOf([row("1")], { ...NO_FILTERS, priority: "unrated" });
    expect(priorities).toEqual([
      { value: "", label: "All priorities (1)" },
      { value: "low", label: "Low (1)" },
      { value: "unrated", label: "Not rated (0)" },
    ]);
  });
});

describe("the line that counts all", () => {
  it("names each priority there is, in order", () => {
    expect(countLine([row("1", { priority: "lowest" }), row("2", { priority: "unrated" }), row("3"), row("4")])).toBe("4 open: 2 low, 1 not rated, 1 lowest");
    expect(countLine([row("1", { priority: "unrated" })])).toBe("1 open: 1 not rated");
    expect(countLine([row("1", { priority: "Odd" }), row("2")])).toBe("2 open: 1 low, 1 Odd");
  });

  it("has words for a priority the page does not know", () => {
    expect(["low", "unrated", "lowest", "constructor"].map(priorityWords)).toEqual(["Low", "Not rated", "Lowest", "constructor"]);
  });
});
