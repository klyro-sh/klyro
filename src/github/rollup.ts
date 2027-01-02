import type { ChecksState } from "../codehost/codehost.js";
import { CHECK_CONTEXT } from "../quality/report.js";

/**
 * How many of the head's rollup contexts are read. A head with more reads as
 * GitHub's own rollup state, so a context not read can never be ignored.
 */
export const ROLLUP_CONTEXTS_PER_HEAD = 100;

/** The rollup fields the clerk's read asks for, inside `statusCheckRollup { ... }`. */
export const ROLLUP_CONTEXTS_FIELDS = `contexts(first: ${ROLLUP_CONTEXTS_PER_HEAD}) { pageInfo { hasNextPage } nodes { __typename
  ... on CheckRun { name status conclusion startedAt completedAt checkSuite { app { databaseId } workflowRun { event workflow { databaseId } } } }
  ... on StatusContext { context state createdAt } } }`;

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
  checkSuite?: {
    app?: { databaseId?: number | null } | null;
    workflowRun?: { event?: string | null; workflow?: { databaseId?: number | null } | null } | null;
  } | null;
  // StatusContext
  context?: string | null;
  state?: string | null;
  createdAt?: string | null;
}

/**
 * When the head's newest check run completed or commit status was set, in
 * epoch milliseconds. Undefined unless every context was read and each has its
 * time, so a check that was not seen can never make the head look older.
 */
export function newestCheckTime(rollup: GqlRollup | null | undefined): number | undefined {
  const contexts = rollup?.contexts;
  if (contexts?.pageInfo?.hasNextPage !== false) return undefined;
  return newestEpoch(
    (contexts.nodes ?? []).map((node) => {
      if (node?.__typename === "StatusContext") return node.createdAt;
      return node?.__typename === "CheckRun" && node.status === "COMPLETED" ? node.completedAt : undefined;
    }),
  );
}

/**
 * The newest of `times` in epoch milliseconds; undefined when one is missing or
 * not a time, and also when the list is empty. A caller for which an empty list
 * means "nothing happened", not "not known", handles it before calling this.
 */
export function newestEpoch(times: ReadonlyArray<string | null | undefined>): number | undefined {
  const ms = times.map((at) => Date.parse(at ?? ""));
  return ms.length === 0 || ms.some(Number.isNaN) ? undefined : Math.max(...ms);
}

/** A review by a bot with write access: when it was submitted, and whether it is an approval that still stands. */
export interface BotReview {
  readonly at: string;
  readonly approved: boolean;
}

/** Check run conclusions GitHub's rollup counts as a failure. */
const FAILED_CONCLUSIONS = new Set(["ACTION_REQUIRED", "CANCELLED", "FAILURE", "STALE", "STARTUP_FAILURE", "TIMED_OUT"]);

/**
 * The results a session reports from a run that can be made again on the same
 * head, as a commit status or as a check run. Only the name is compared, not the
 * App, workflow or account: a failure of another's with such a name is told later,
 * once nothing runs, and never counts as passed.
 */
const RERUN_RESULTS: ReadonlySet<string | null | undefined> = new Set([CHECK_CONTEXT.proof, CHECK_CONTEXT.scenario]);

/**
 * The head's checks as the clerk counts them. GitHub's rollup state, with two
 * exceptions. A failed `klyro/proof` or `klyro/scenario` reads as pending while
 * any other check still runs: the result stays on the head until a new report replaces
 * it, so GitHub would say FAILURE all through a CI job that is run again for
 * that report. Once nothing runs, it is a failure like any other.
 *
 * And a cancelled check run that another run took over does not fail the
 * head:
 *
 * - a newer check run of the same job on the head that passed or still runs:
 *   the same name, App, workflow and event, and not a skipped or neutral run,
 *   which checked nothing (a second `pull_request_target` run on one head cancels
 *   the first, and the rollup lists both), or
 * - a `pull_request_target` run with a bot's review on the head submitted
 *   after it was cancelled: a review command cancels the review a push
 *   started, and the command's own run is on the default branch, never on the
 *   head, so the review it posts is the only trace of it on the PR, or
 * - a `pull_request_target` run with a bot's approval of the head submitted
 *   since it started: a review command can cancel it in the seconds after it
 *   posted its approval, and the command's run then skips the approved head
 *   and posts nothing. Only an approval counts here, since a run posts other
 *   reviews before it is done.
 *
 * `botReviewsAtHead` holds the reviews on the head by bots with write access;
 * a person's review never stands in for a run. Anything else
 * stays as GitHub says, and a rollup with a context that was not read keeps
 * GitHub's state.
 */
export function rollupChecks(rollup: GqlRollup | null | undefined, botReviewsAtHead: readonly BotReview[]): ChecksState {
  const state = rollupState(rollup?.state);
  // Only a rollup GitHub called FAILURE, not ERROR, can be narrowed: an error status is never ignored.
  if (rollup?.state !== "FAILURE") return state;
  const contexts = rollup.contexts;
  if (contexts?.pageInfo?.hasNextPage !== false) return state;
  const all = contexts.nodes ?? [];
  const nodes = all.filter((n): n is GqlRollupContext => n !== null);
  // A context GitHub left out may be the one that failed.
  if (nodes.length < all.length) return state;
  let pending = false;
  let ignored = false;
  let resultFailed = false;
  for (const node of nodes) {
    if (node.__typename === "StatusContext") {
      const s = node.state ?? "";
      if (s === "FAILURE" && RERUN_RESULTS.has(node.context)) {
        resultFailed = true;
        continue;
      }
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
    if (conclusion === "FAILURE" && RERUN_RESULTS.has(node.name)) {
      resultFailed = true;
      continue;
    }
    if (conclusion !== "CANCELLED" || !superseded(node, nodes, botReviewsAtHead)) return "failure";
    ignored = true;
  }
  if (resultFailed) return pending ? "pending" : "failure";
  // GitHub counts a failure that no context read explains: keep it.
  if (!ignored) return state;
  return pending ? "pending" : "success";
}

function superseded(run: GqlRollupContext, nodes: readonly GqlRollupContext[], botReviewsAtHead: readonly BotReview[]): boolean {
  const started = Date.parse(run.startedAt ?? "");
  const newerRun =
    !Number.isNaN(started) && nodes.some((other) => other !== run && sameJob(other, run) && checksHead(other) && Date.parse(other.startedAt ?? "") > started);
  if (newerRun) return true;
  if (run.checkSuite?.workflowRun?.event !== "pull_request_target") return false;
  const ended = Date.parse(run.completedAt ?? "");
  // A time that is missing is NaN, and no comparison with it holds.
  return botReviewsAtHead.some(({ at, approved }) => Date.parse(at) > ended || (approved && Date.parse(at) >= started));
}

/** Whether a run stands in for a cancelled one: it passed, or it still runs (then the head reads as pending). */
function checksHead(run: GqlRollupContext): boolean {
  return run.status !== "COMPLETED" || run.conclusion === "SUCCESS";
}

/** Job names repeat across workflows and Apps, so the name alone does not tell; an App not known never matches. */
function sameJob(a: GqlRollupContext, b: GqlRollupContext): boolean {
  const app = a.checkSuite?.app?.databaseId;
  const [runA, runB] = [a.checkSuite?.workflowRun, b.checkSuite?.workflowRun];
  return (
    a.__typename === "CheckRun" &&
    a.name === b.name &&
    typeof app === "number" &&
    app === b.checkSuite?.app?.databaseId &&
    runA?.workflow?.databaseId === runB?.workflow?.databaseId &&
    runA?.event === runB?.event
  );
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
