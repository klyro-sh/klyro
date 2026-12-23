import type { ReviewDecision } from "./codehost.js";

/**
 * Which reviews approve a change, in one place: the code host's read of a
 * ticket's changes, the clerk before it merges, and `klyro change reviews` all
 * go by these functions. They are pure.
 */

/** A reviewer's newest verdict, as far as the rule needs it; a list of them may hold more fields. */
export interface Verdict {
  /** `APPROVED`, `CHANGES_REQUESTED` or another state, in capitals. */
  readonly state: string;
  /** Null for a deleted account. */
  readonly author: { readonly login: string } | null;
  /** The commit it was given on; null when the host names none. */
  readonly commit: { readonly oid: string } | null;
}

/** Why a verdict never counts, whatever its reviewer's access; undefined when it counts with write access. */
export function neverCounts(verdict: Verdict, changeAuthor: string): "deleted-account" | "change-author" | undefined {
  if (verdict.author === null) return "deleted-account";
  return verdict.author.login.toLowerCase() === changeAuthor.toLowerCase() ? "change-author" : undefined;
}

/**
 * The verdicts that count, with all their fields: `writers` holds the newest
 * verdict of each reviewer with write access, and the change's author and a
 * deleted account never count.
 */
export function countedVerdicts<T extends Verdict>(writers: ReadonlyArray<T | null>, changeAuthor: string): T[] {
  return writers.filter((v): v is T => v !== null && neverCounts(v, changeAuthor) === undefined);
}

/** Whether the counted verdicts approve the head: one approves that commit, and none asks for changes, on any commit. */
export function approvesHead(counted: readonly Verdict[], headSha: string): boolean {
  return counted.some((v) => v.state === "APPROVED" && v.commit?.oid === headSha) && !counted.some((v) => v.state === "CHANGES_REQUESTED");
}

const REVIEW_DECISIONS: readonly ReviewDecision[] = ["approved", "changes_requested", "review_required", "none"];

/** The host's own decision, in any case. None, or one Klyro does not know, reads as `none`. */
export function readDecision(value: string | null | undefined): ReviewDecision {
  const decision = value?.toLowerCase();
  return REVIEW_DECISIONS.find((known) => known === decision) ?? "none";
}

/** Whether the reviews let the clerk merge: the head is approved, and the host's own decision does not say otherwise. */
export function reviewsAllowMerge(approvedAtHead: boolean, decision: ReviewDecision): boolean {
  return approvedAtHead && (decision === "approved" || decision === "none");
}
