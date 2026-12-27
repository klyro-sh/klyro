/**
 * The pull request only the owner can merge (SPEC.md "Held review findings",
 * "The owner's own merge"): the AI reviewer approves none with an accepted
 * finding, and the clerk merges only an approved one. The rules and the texts
 * of its Inbox item are here, all pure; the clerk (./clerk.ts) reads GitHub
 * and keeps the item in `escalated`. The item gives nobody a right: the owner
 * merges on GitHub, under GitHub's own rules.
 */
import type { FindingThreadsRead, LinkedPull } from "../codehost/codehost.js";
import { reviewsAllowMerge } from "../codehost/verdicts.js";
import { type ChangeRef, formatChangeRef, parseChangeRef } from "../refs.js";
import type { FindingKey } from "./finding-answers.js";
import { afterHead, storedFindingOf } from "./held-findings.js";
import { isGreen, isMergeable } from "./merge-rules.js";
import { completeReviewerStates, sameLogin, type StateStatus } from "./reviewer-state.js";
import type { Escalation } from "./state.js";

/** Starts the key of the item in `escalated`; the clerk's run keeps these over its start, unlike its other entries. */
const OWNER_MERGE_KEY = "owner-merge:";

/** The entry's state while the owner can merge the pull request on GitHub. */
export const OWNER_MERGE = "owner-merge";
/** The entry's state while GitHub does not let the owner merge it without an approval. */
export const OWNER_APPROVAL = "owner-approval";

export function isOwnerMergeState(state: string): boolean {
  return state === OWNER_MERGE || state === OWNER_APPROVAL;
}

export function ownerMergeKey(pr: string, head: string): string {
  return `${OWNER_MERGE_KEY}${pr.toLowerCase()}:${head}`;
}

export function isOwnerMergeKey(key: string): boolean {
  return key.startsWith(OWNER_MERGE_KEY);
}

/**
 * What the pull request alone says, before its threads are read: "no" when a
 * condition does not hold, "unknown" when only GitHub's merge state is missing.
 * `gateGaps` is what `qualityGateGaps` gave, empty where no gate is asked for.
 */
export function mayWaitForOwner(pull: LinkedPull, gateGaps: readonly string[]): "yes" | "no" | "unknown" {
  const candidate =
    pull.state === "open" &&
    !pull.draft &&
    pull.closesCount === 1 &&
    pull.defaultBranch !== "" &&
    pull.baseRef === pull.defaultBranch &&
    isGreen(pull) &&
    gateGaps.length === 0 &&
    !pull.conflicting &&
    pull.reviewDecision !== "changes_requested" &&
    !reviewsAllowMerge(pull.approvedAtHead, pull.reviewDecision);
  if (!candidate) return "no";
  if (pull.mergeState === "unknown") return "unknown";
  return pull.mergeState === "blocked" || isMergeable(pull) ? "yes" : "no";
}

/** A finding in one of these states asks nothing more of the worker. */
const SETTLED: ReadonlySet<StateStatus> = new Set(["accepted", "fixed", "dismissed", "refuted"]);

/**
 * The accepted findings that keep the reviewer from approving the head, or
 * undefined when the owner's merge is not the one thing left: a finding that
 * is not settled, a state older than the head commit, a trusted thread that
 * is open for anything else, no accepted finding, an accepted one stored by a
 * Bot that never requested changes here, or a read that is not complete. The caller checks that `read` is about the pull request's head.
 */
export function acceptedOnly(pull: Pick<LinkedPull, "reviewThreads">, read: FindingThreadsRead): FindingKey[] | undefined {
  const states = completeReviewerStates(read);
  if (states === undefined || !states.every((s) => afterHead(read, s))) return undefined;
  if (!states.every((s) => s.findings.every((f) => SETTLED.has(f.status)))) return undefined;
  const asked = (login: string) => (read.changesOrDismissed ?? []).some((r) => r.bot && sameLogin(r.author, login));
  if (states.some((s) => s.findings.some((f) => f.status === "accepted") && !asked(s.by))) return undefined;
  const settledThreads = new Set(read.threads.filter((t) => storedFindingOf(states, t) !== undefined).map((t) => t.id));
  if ((pull.reviewThreads ?? []).some((t) => t.trusted && !t.resolved && !settledThreads.has(t.id))) return undefined;
  const accepted = states.flatMap((s) => s.findings.filter((f) => f.status === "accepted").map((f) => ({ findingId: f.id, mention: s.mention })));
  return accepted.length > 0 ? accepted : undefined;
}

/** How many finding ids the text names. */
const NAMED_FINDINGS = 5;

function findingsText(ids: readonly string[]): string {
  const more = ids.length - NAMED_FINDINGS;
  return `${ids.length === 1 ? "finding" : "findings"} ${ids.slice(0, NAMED_FINDINGS).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** What stands between the PR and the short sha, and right after it, at the start of the text: `ownerMergePull` reads the PR back by the same words. */
const READY_ON = " is ready on ";
const NOT_MERGED = ", but Klyro cannot merge it: ";

const ANOTHER_APPROVES = "have another account with write access approve this head";

/** The entry's state and text. Only Klyro's words, refs, the short sha and checked finding ids go in; no GitHub text does. */
export function ownerMergeEntry(
  pull: Pick<LinkedPull, "ref" | "headSha" | "mergeState" | "reviewThreads">,
  facts: { readonly accepted: readonly FindingKey[]; readonly byOwner: boolean; readonly mayBypass: boolean },
): Pick<Escalation, "state" | "text"> {
  const blocked = pull.mergeState === "blocked";
  const state = blocked && !facts.mayBypass ? OWNER_APPROVAL : OWNER_MERGE;
  const ids = [...new Set(facts.accepted.map((f) => f.findingId))].sort();
  const way =
    state === OWNER_APPROVAL
      ? `GitHub does not let you merge it without an approval: ${ANOTHER_APPROVES}, and Klyro goes on with it.`
      : `Merge it on GitHub, ${blocked ? "where you confirm that you bypass the missing approval, " : ""}or ${ANOTHER_APPROVES} and Klyro goes on with it.`;
  const threads = blocked && (pull.reviewThreads ?? []).some((t) => !t.resolved) ? " Resolve its open review threads on GitHub too." : "";
  return {
    state,
    text: `${formatChangeRef(pull.ref)}${READY_ON}${pull.headSha.slice(0, 7)}${NOT_MERGED}${facts.byOwner ? "you" : "a maintainer"} accepted ${findingsText(ids)}, and the AI reviewer approves no pull request with an accepted finding. ${way}${threads} Klyro has not checked it for sensitive files or new dependencies, so look at its files first.`,
  };
}

const OWNER_MERGE_START = new RegExp(`^([^\\s:]+)${READY_ON}[0-9a-f]{7}${NOT_MERGED}`);

/** The pull request an `ownerMergeEntry` text names, or undefined for any other text. */
export function ownerMergePull(text: string): ChangeRef | undefined {
  const head = OWNER_MERGE_START.exec(text)?.[1];
  if (head === undefined) return undefined;
  try {
    return parseChangeRef(head);
  } catch {
    return undefined;
  }
}
