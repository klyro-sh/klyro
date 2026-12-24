import { describe, expect, it } from "vitest";
import type { DecisionViewJson } from "../../../../src/web/shared";
import { autoAfter, type Known, shownView } from "./open-decision";

describe("which decision opens by itself", () => {
  const wide = { named: false, loaded: true, narrow: false, oldest: "a" };
  it.each([
    ["waits for the first answer", undefined, { ...wide, loaded: false }, undefined],
    ["is the oldest at the first answer", undefined, wide, "a"],
    ["is none when nothing is open", undefined, { ...wide, oldest: undefined }, null],
    ["stays when an older one arrives", "b", wide, "b"],
    ["ends when the address names one", "b", { ...wide, named: true }, null],
    ["ends on a narrow window", "b", { ...wide, narrow: true }, null],
    ["does not start again", null, wide, null],
  ] as const)("%s", (_, auto, seen, then) => {
    expect(autoAfter(auto, seen)).toBe(then);
    expect(autoAfter(then, seen)).toBe(then);
  });
});

describe("what shows of the open decision", () => {
  const view = (id: string, status: "open" | "withdrawn" = "open") => ({ decision: { status, posted: { id } }, settled: false }) as unknown as DecisionViewJson;
  const [listed, older, last, past] = [view("a"), view("a"), view("a"), view("a", "withdrawn")];
  const none: Known = { id: "a", listed: undefined, older: undefined, answered: false, last: undefined };
  it.each([
    ["the first read's", { listed, older, last }, listed],
    ["the second's when that is past", { listed, older: past, last }, past],
    ["the last seen until the second read has answered", { older, last }, last],
    ["the second's once it has", { older, last, answered: true }, older],
    ["nothing when neither has it", { last, answered: true }, undefined],
    ["nothing of another decision", { last: view("b") }, undefined],
  ] as const)("is %s", (_, known, shown) => {
    expect(shownView({ ...none, ...known })).toBe(shown);
    expect(shownView({ ...none, ...known, last: shown ?? known.last })).toBe(shown);
  });
});
