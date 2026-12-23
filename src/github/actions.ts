import type { CiJob } from "../codehost/codehost.js";
import { type ChangeRef, changeRepo, type TicketRef, ticketRepo } from "../refs.js";
import type { GitHubClient } from "./client.js";
import { parseRepo } from "./refs.js";

/** The workflow whose runs the clerk reads: Klyro's own CI. */
const CI_WORKFLOW = "ci.yml";

/** A `ci.yml` run as the runs list gives it. */
export interface CiRunSummary {
  readonly id: number;
  readonly runNumber: number;
  readonly status: string;
  /** `run_attempt`: 1 for the first attempt, 2 after one re-run. */
  readonly attempt: number;
  readonly url: string;
}

function repoParams(at: ChangeRef | TicketRef): { owner: string; repo: string } {
  return parseRepo(at.kind === "ticket" ? ticketRepo(at) : changeRepo(at));
}

/**
 * The newest `ci.yml` run on headSha from the repo itself: the one with the
 * highest run number among the five GitHub lists first. A run from a fork at
 * the same commit (anyone may open a PR from the owner's public head) is left
 * out, so it can neither hold nor take the owner's re-run. Undefined when
 * there is none, or when the repo has no `ci.yml` workflow (404).
 */
export async function latestCiRun(client: GitHubClient, change: ChangeRef, headSha: string): Promise<CiRunSummary | undefined> {
  const params = repoParams(change);
  const own = `${params.owner}/${params.repo}`.toLowerCase();
  let runs: ReadonlyArray<{
    id: number;
    run_number: number;
    status: string | null;
    run_attempt?: number;
    html_url: string;
    head_repository?: { full_name?: string } | null;
  }>;
  try {
    const { data } = await client.rest.actions.listWorkflowRuns({ ...params, workflow_id: CI_WORKFLOW, head_sha: headSha, per_page: 5 });
    runs = data.workflow_runs;
  } catch (error) {
    if ((error as { status?: number }).status === 404) return undefined;
    throw error;
  }
  let newest: CiRunSummary | undefined;
  for (const run of runs) {
    if (run.head_repository?.full_name?.toLowerCase() !== own) continue;
    if (newest !== undefined && run.run_number <= newest.runNumber) continue;
    newest = { id: run.id, runNumber: run.run_number, status: run.status ?? "", attempt: run.run_attempt ?? 1, url: run.html_url };
  }
  return newest;
}

/**
 * The newest `ci.yml` run a push to the repo's default branch started: the one
 * with the highest run number among the five GitHub lists first. A pull
 * request's run never counts, whatever its branch is called. Undefined when
 * there is none, or when the repo has no `ci.yml` workflow (404).
 */
export async function latestDefaultBranchRun(client: GitHubClient, at: TicketRef): Promise<(CiRunSummary & { readonly branch: string; readonly headSha: string }) | undefined> {
  const params = repoParams(at);
  const { data: info } = await client.rest.repos.get(params);
  const branch = info.default_branch;
  try {
    const { data } = await client.rest.actions.listWorkflowRuns({ ...params, workflow_id: CI_WORKFLOW, branch, event: "push", per_page: 5 });
    const run = [...data.workflow_runs].sort((a, b) => b.run_number - a.run_number)[0];
    if (run === undefined) return undefined;
    return { id: run.id, runNumber: run.run_number, status: run.status ?? "", attempt: run.run_attempt ?? 1, url: run.html_url, branch, headSha: run.head_sha };
  } catch (error) {
    if ((error as { status?: number }).status === 404) return undefined;
    throw error;
  }
}

/** The latest attempt of each job of a run. */
export async function runJobs(client: GitHubClient, change: ChangeRef | TicketRef, runId: number): Promise<CiJob[]> {
  const { data } = await client.rest.actions.listJobsForWorkflowRun({ ...repoParams(change), run_id: runId, filter: "latest", per_page: 50 });
  return data.jobs.map((job) => ({
    name: job.name,
    status: job.status,
    conclusion: job.conclusion ?? null,
    runnerName: job.runner_name ?? null,
    steps: job.steps?.length ?? 0,
    url: job.html_url ?? "",
  }));
}

/** Re-runs the failed and cancelled jobs of a run. */
export async function rerunFailedJobs(client: GitHubClient, change: ChangeRef | TicketRef, runId: number): Promise<void> {
  await client.rest.actions.reRunWorkflowFailedJobs({ ...repoParams(change), run_id: runId });
}
