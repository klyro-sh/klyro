/** The one rule for which reviews approve a change (src/codehost/verdicts.ts), one case per condition. */
import { describe, expect, it } from "vitest";
import { approvesHead, countedVerdicts, neverCounts, readDecision, reviewsAllowMerge, type Verdict } from "../src/codehost/verdicts.js";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const verdict = (state: string, oid: string | null = HEAD, login: string | null = "alice"): Verdict => ({
  state,
  author: login === null ? null : { login },
  commit: oid === null ? null : { oid },
});

describe("neverCounts", () => {
  it.each<[string, Verdict, string, string | undefined]>([
    ["a deleted account", verdict("APPROVED", HEAD, null), "owner", "deleted-account"],
    ["a deleted account on a change whose author is not known", verdict("APPROVED", HEAD, null), "", "deleted-account"],
    ["the change's author, whatever the case", verdict("APPROVED", HEAD, "OWNER"), "Owner", "change-author"],
    ["anyone else", verdict("APPROVED"), "owner", undefined],
  ])("gives the reason for %s", (_, review, author, reason) => {
    expect(neverCounts(review, author)).toBe(reason);
  });
});

describe("countedVerdicts", () => {
  it("gives back each review as it was, with all its fields", () => {
    const review = { ...verdict("APPROVED"), id: "R1", submittedAt: "2026-12-10T10:00:00Z" };
    const counted = countedVerdicts([review], "owner");
    expect(counted).toEqual([review]);
    expect(counted[0]).toBe(review);
  });

  it.each<[string, Verdict | null]>([
    ["the change's author, whatever the case", verdict("APPROVED", HEAD, "OWNER")],
    ["a deleted account", verdict("APPROVED", HEAD, null)],
    ["a review that was not read", null],
  ])("leaves out %s", (_, review) => {
    expect(countedVerdicts([review], "Owner")).toEqual([]);
  });

  it("counts every reviewer when the change's author is not known", () => {
    expect(countedVerdicts([verdict("APPROVED")], "")).toHaveLength(1);
  });
});

describe("approvesHead", () => {
  it.each<[string, Verdict[], boolean]>([
    ["an approval of the head", [verdict("APPROVED")], true],
    ["no verdict", [], false],
    ["an approval of another commit", [verdict("APPROVED", OTHER)], false],
    ["an approval without a commit", [verdict("APPROVED", null)], false],
    ["another state on the head", [verdict("DISMISSED")], false],
    ["a change request on the head beside an approval", [verdict("APPROVED"), verdict("CHANGES_REQUESTED")], false],
    ["a change request on another commit beside an approval", [verdict("APPROVED"), verdict("CHANGES_REQUESTED", OTHER)], false],
    ["an approval of another commit beside one of the head", [verdict("APPROVED", OTHER), verdict("APPROVED")], true],
  ])("%s", (_, counted, approved) => {
    expect(approvesHead(counted, HEAD)).toBe(approved);
  });
});

describe("readDecision", () => {
  it.each([
    ["APPROVED", "approved"],
    ["CHANGES_REQUESTED", "changes_requested"],
    ["REVIEW_REQUIRED", "review_required"],
    ["approved", "approved"],
    ["SOMETHING_NEW", "none"],
    ["something_new", "none"],
    ["", "none"],
    [null, "none"],
    [undefined, "none"],
  ])("reads %s as %s", (value, decision) => {
    expect(readDecision(value)).toBe(decision);
  });
});

describe("reviewsAllowMerge", () => {
  it.each([
    [true, "approved", true],
    [true, "none", true],
    [true, "review_required", false],
    [true, "changes_requested", false],
    [false, "approved", false],
    [false, "none", false],
  ] as const)("approved at the head %s, decision %s: %s", (approvedAtHead, decision, allowed) => {
    expect(reviewsAllowMerge(approvedAtHead, decision)).toBe(allowed);
  });
});
