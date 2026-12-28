import { describe, expect, it } from "vitest";
import { actionCommand, findingIds } from "../../../../src/web/shared-actions";
import type { FindingRow } from "../../../../src/web/shared-admin";
import { canSelect, noDismissReason, noTicketReason, stillSelected } from "./findings-select";

const AT = "2026-12-23T12:00:00.000Z";
const row = (id: string, extra: Partial<FindingRow> = {}): FindingRow => ({ id, repo: "o/r", priority: "low", where: "a.ts", what: id, seen: 1, firstSeen: AT, lastSeen: AT, tracks: ["o/r#1"], ...extra });
const rows = (count: number, extra?: Partial<FindingRow>) => Array.from({ length: count }, (_, i) => row(`N-${i}`, extra));
const promoting = row("P", { promotion: { track: "o/r#1" } });

describe("the selection's rules", () => {
  it("keep only ticked rows that show and can be selected, in the page's order", () => {
    expect([row("A"), promoting].map(canSelect)).toEqual([true, false]);
    expect(stillSelected(new Set(["B", "gone", "P", "A"]), [row("A"), promoting, row("C"), row("B")]).map((r) => r.id)).toEqual(["A", "B"]);
  });

  it("name the first reason that holds, several repos before the number, and the number before the track", () => {
    const none = { tracks: [] };
    expect(noTicketReason([...rows(21, none), row("S", { repo: "o/s" })], true)?.text).toBe("A ticket takes problems of one repo; these are of 2.");
    expect(noTicketReason(rows(21, none), true)?.text).toBe("A ticket takes at most 20 problems.");
    expect(noTicketReason(rows(20, none), true)).toEqual({ text: "The tracks could not be read." });
    expect(noTicketReason(rows(1, none), false)).toEqual({ text: "No track of o/r; add one with", command: "klyro track add" });
    expect(noTicketReason(rows(20), false)).toBeUndefined();
    expect([500, 501].map((count) => noDismissReason(rows(count))?.text)).toEqual([undefined, "At most 500 problems are dismissed at once."]);
  });
});

describe("the command of an action on several findings", () => {
  const promote = { kind: "finding-promote", id: "N-a", track: "o/r#1" } as const;
  const dismiss = { kind: "finding-dismiss", id: "N-a", reason: "not now" } as const;

  it("is the one of a single finding without others and with none", () => {
    for (const extra of [{}, { others: [] }]) {
      expect(actionCommand({ ...promote, ...extra })).toBe("klyro finding promote N-a --track o/r#1");
      expect(actionCommand({ ...dismiss, ...extra })).toBe("klyro finding dismiss N-a --reason 'not now'");
    }
  });

  it("names every id once, the first one first", () => {
    const others = ["N-b", "N-a", "N-c", "N-b"];
    expect(findingIds({ id: "N-a", others })).toEqual(["N-a", "N-b", "N-c"]);
    expect(actionCommand({ ...promote, others })).toBe("klyro finding promote N-a N-b N-c --track o/r#1");
    expect(actionCommand({ ...dismiss, others })).toBe("klyro finding dismiss N-a N-b N-c --reason 'not now'");
  });
});
