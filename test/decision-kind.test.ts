/**
 * The Inbox names a decision's kind (web/src/decision-groups.ts) without the fields the server reads for it
 * (src/web/needs.ts), so both name the same decisions here, with the ids the clerk and `klyro repo-trust` make.
 */
import { expect, it } from "vitest";
import type { Decision } from "../src/decisions/model.js";
import { mergeQuestionId } from "../src/pipeline/merge-hold.js";
import { repoTrustDecisionId } from "../src/pipeline/repo-trust.js";
import { NeedNames } from "../src/web/needs.js";
import type { DecisionViewJson } from "../src/web/shared.js";
import { kindOf } from "../web/src/decision-groups.js";

type Pull = Parameters<typeof mergeQuestionId>[0];
const pull: Pull = { ref: { kind: "change", provider: "github", key: "acme/app#7" }, headSha: "a".repeat(40) } as Pull;
const mergeId = mergeQuestionId(pull);

it.each([
  ["Merge", "the clerk's merge question", { id: mergeId, session: "clerk", kind: "approval" }],
  ["Merge", "one it asked again", { id: `${mergeId}-2`, session: "clerk", kind: "approval" }],
  ["Merge", "its question about a pull request of the triage", { id: "merge-triage-7-x", session: "clerk", kind: "approval", pr: "acme/app#1", triage: true }],
  ["Folder trust", "a folder trust", { id: "trust-worker-7", session: "clerk", kind: "approval", askFirst: "trust-folder", trust: {} }],
  ["Folder trust", "a standing folder trust", { id: repoTrustDecisionId("acme/app"), session: "clerk", kind: "approval", askFirst: "loosen-access", repoTrust: {} }],
  ["Decision", "another session's, with an id like the clerk's", { id: mergeId, session: "klyro-manager-app", kind: "approval" }],
  ["Decision", "a manager's question", { id: "cache-place", session: "klyro-manager-app", kind: "choice" }],
])("the Inbox and Needs you both say %s for %s", (kind, _, posted) => {
  const decision = { status: "open", postedAt: "2026-12-24T08:00:00.000Z", posted: { track: "acme/app#1", question: "Go on?", ...posted } };
  expect(new NeedNames([], []).decision(decision as unknown as Decision).label).toBe(kind);
  expect(kindOf({ decision } as unknown as DecisionViewJson)).toBe(kind);
});
