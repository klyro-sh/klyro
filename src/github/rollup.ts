import type { ChecksState } from "../codehost/codehost.js";

/**
 * How many of the head's rollup contexts are read. A head with more reads as
 * GitHub's own rollup state, so a context not read can never be ignored.
 */
export const ROLLUP_CONTEXTS_PER_HEAD = 100;

/** The rollup fields the clerk's read asks for, inside `statusCheckRollup { ... }`. */
export const ROLLUP_CONTEXTS_FIELDS = `contexts(first: ${ROLLUP_CONTEXTS_PER_HEAD}) { pageInfo { hasNextPage } nodes { __typename
  ... on CheckRun { name status conclusion startedAt completedAt checkSuite { workflowRun { event } } }
  ... on StatusContext { state } } }`;

export interface GqlRollup {
  state: string;
  contexts?: {
    pageInfo?: { hasNextPage?: boolean | null } | null;
    nodes: Array<GqlRollupContext | null> | null;
  } | null;
}

export interface GqlRollupContext {
  __typename?: string;
  // CheckRun
  name?: string | null;
  status?: string | null;
  conclusion?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  checkSuite?: { workflowRun?: { event?: string | null } | null } | null;
  // StatusContext
  state?: string | null;
}

/** Check run conclusions GitHub's rollup counts as a failure. */
const FAILED_CONCLUSIONS = new Set(["ACTION_REQUIRED", "CANCELLED", "FAILURE", "STALE", "STARTUP_FAILURE", "TIMED_OUT"]);

/**
 * The head's checks as the clerk counts them. GitHub's rollup state, except
 * that a cancelled check run that another run took over does not fail the
 * head:
 *
 * - a newer check run with the same name on the head (a second
 *   `pull_request_target` run on one head cancels the first, and the rollup
 *   lists both), or
 * - a `pull_request_target` run with a review on the head submitted after it
 *   was cancelled: a review command cancels the review a push started, and
 *   the command's own run is on the default branch, never on the head, so the
 *   review it posts is the only trace of it on the PR.
 *
 * Anything else stays as GitHub says, and a rollup with more contexts than were
 * read keeps GitHub's state.
 */
export function rollupChecks(rollup: GqlRollup | null | undefined, reviewsAtHead: readonly string[]): ChecksState {
  const state = rollupState(rollup?.state);
  if (state !== "failure" || rollup === null || rollup === undefined) return state;
  const contexts = rollup.contexts;
  if (contexts === null || contexts === undefined || contexts.pageInfo?.hasNextPage !== false) return state;
  const nodes = (contexts.nodes ?? []).filter((n): n is GqlRollupContext => n !== null);
  // Only a rollup GitHub called FAILURE, not ERROR, can be narrowed: an error status is never ignored.
  if (rollup.state !== "FAILURE") return state;
  let pending = false;
  for (const node of nodes) {
    if (node.__typename === "StatusContext") {
      const s = node.state ?? "";
      if (s === "FAILURE" || s === "ERROR") return "failure";
      if (s !== "SUCCESS") pending = true;
      continue;
    }
    if (node.__typename !== "CheckRun") return state;
    if (node.status !== "COMPLETED") {
      pending = true;
      continue;
    }
    const conclusion = node.conclusion ?? "";
    if (!FAILED_CONCLUSIONS.has(conclusion)) continue;
    if (conclusion !== "CANCELLED" || !superseded(node, nodes, reviewsAtHead)) return "failure";
  }
  return pending ? "pending" : "success";
}

function superseded(run: GqlRollupContext, nodes: readonly GqlRollupContext[], reviewsAtHead: readonly string[]): boolean {
  const started = Date.parse(run.startedAt ?? "");
  const newerSameName =
    !Number.isNaN(started) &&
    nodes.some((other) => other !== run && other.__typename === "CheckRun" && other.name === run.name && Date.parse(other.startedAt ?? "") > started);
  if (newerSameName) return true;
  if (run.checkSuite?.workflowRun?.event !== "pull_request_target") return false;
  const ended = Date.parse(run.completedAt ?? "");
  return !Number.isNaN(ended) && reviewsAtHead.some((at) => Date.parse(at) > ended);
}

function rollupState(state: string | undefined): ChecksState {
  switch (state) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "none";
  }
}
