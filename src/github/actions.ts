import { type CiArtifact, type CiJob, type CiJobRead, type CiRunSource, type HeadRun, PUSH_RUNS, type PushRun } from "../codehost/codehost.js";
import { ArtifactDownloadError, badAnswer, type DownloadLimits, downloadFrom, networkCode, redirectAddress } from "../codehost/download.js";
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

/**
 * The newest `ci.yml` runs a push to `branch` started, highest run number
 * first. GitHub filters by event and branch, and both are compared again. None
 * when the repo has no `ci.yml` workflow (404).
 */
export async function pushRuns(client: GitHubClient, repo: string, branch: string, signal: AbortSignal): Promise<PushRun[]> {
  const params = parseRepo(repo);
  try {
    const { data } = await client.rest.actions.listWorkflowRuns({ ...params, workflow_id: CI_WORKFLOW, branch, event: "push", per_page: PUSH_RUNS, request: { signal } });
    return data.workflow_runs
      .filter((run) => run.event === "push" && run.head_branch === branch)
      .map((run) => ({ id: run.id, headSha: run.head_sha, runNumber: run.run_number, status: run.status ?? "", conclusion: run.conclusion ?? null }))
      .sort((a, b) => b.runNumber - a.runNumber);
  } catch (error) {
    if ((error as { status?: number }).status === 404) return [];
    throw error;
  }
}

/** The latest attempt of each job of a run in the ref's repo. */
export async function runJobs(client: GitHubClient, at: ChangeRef | TicketRef, runId: number): Promise<CiJob[]> {
  return latestJobs(client, repoParams(at), runId);
}

/** The latest attempt of each job of a run in `repo` (`owner/repo`). */
export async function runJobsInRepo(client: GitHubClient, repo: string, runId: number, signal: AbortSignal): Promise<CiJob[]> {
  return latestJobs(client, parseRepo(repo), runId, signal);
}

async function latestJobs(client: GitHubClient, repo: ReturnType<typeof parseRepo>, runId: number, signal?: AbortSignal): Promise<CiJob[]> {
  const { data } = await client.rest.actions.listJobsForWorkflowRun({
    ...repo,
    run_id: runId,
    filter: "latest",
    per_page: 50,
    ...(signal !== undefined ? { request: { signal } } : {}),
  });
  return data.jobs.map((job) => ({
    name: job.name,
    status: job.status,
    conclusion: job.conclusion ?? null,
    runnerName: job.runner_name ?? null,
    steps: job.steps?.length ?? 0,
    url: job.html_url ?? "",
  }));
}

/** One job of the change's repo by its id, with its steps; undefined when the repo has no such job (404). */
export async function readJob(client: GitHubClient, change: ChangeRef, jobId: number): Promise<CiJobRead | undefined> {
  try {
    const { data } = await client.rest.actions.getJobForWorkflowRun({ ...repoParams(change), job_id: jobId });
    return {
      id: data.id,
      name: data.name,
      status: data.status,
      conclusion: data.conclusion ?? null,
      headSha: data.head_sha,
      url: data.html_url ?? `https://github.com/${changeRepo(change)}/actions/runs/${data.run_id}/job/${data.id}`,
      steps: (data.steps ?? []).map((step) => ({
        number: step.number,
        name: step.name,
        conclusion: step.conclusion ?? null,
        startedAt: step.started_at ?? null,
        completedAt: step.completed_at ?? null,
      })),
    };
  } catch (error) {
    if ((error as { status?: number }).status === 404) return undefined;
    throw error;
  }
}

/**
 * Every run of any workflow on exactly headSha from the repo itself, all
 * pages read. As in `latestCiRun`, a fork's run at the same commit is left out.
 */
export async function runsOnHead(client: GitHubClient, change: ChangeRef, headSha: string): Promise<HeadRun[]> {
  const params = repoParams(change);
  const own = `${params.owner}/${params.repo}`.toLowerCase();
  const runs = await client.paginate(client.rest.actions.listWorkflowRunsForRepo, { ...params, head_sha: headSha, per_page: 100 });
  return runs
    .filter((run) => {
      // GitHub sends null for a deleted fork, whatever the client's types say.
      const from = run.head_repository as { full_name?: string } | null;
      return run.head_sha === headSha && from?.full_name?.toLowerCase() === own;
    })
    .map((run) => ({
      id: run.id,
      workflowId: run.workflow_id,
      workflow: run.name ?? `workflow ${run.workflow_id}`,
      event: run.event,
      runNumber: run.run_number,
      headBranch: run.head_branch ?? "",
      status: run.status ?? "",
      conclusion: run.conclusion ?? null,
      attempt: run.run_attempt ?? null,
      url: run.html_url,
    }));
}

/** Re-runs the failed and cancelled jobs of a run; with `once`, without the client's retries. */
export async function rerunFailedJobs(client: GitHubClient, change: ChangeRef | TicketRef, runId: number, { once = false }: { readonly once?: boolean } = {}): Promise<void> {
  await client.rest.actions.reRunWorkflowFailedJobs({ ...repoParams(change), run_id: runId, ...(once ? { request: { retries: 0 } } : {}) });
}

/** A run of any workflow by its id, and where its head came from; undefined when the repo has no such run (404). */
export async function runSource(client: GitHubClient, at: TicketRef, runId: number): Promise<CiRunSource | undefined> {
  try {
    const { data } = await client.rest.actions.getWorkflowRun({ ...repoParams(at), run_id: runId });
    // GitHub sends null for a deleted fork, whatever the client's types say.
    const from = data.head_repository as { id: number } | null;
    return { status: data.status ?? "", fromOwnRepo: from !== null && from.id === data.repository.id, headBranch: data.head_branch ?? "", headSha: data.head_sha };
  } catch (error) {
    if ((error as { status?: number }).status === 404) return undefined;
    throw error;
  }
}

/** Every artifact of a run whose name is exactly `name`: GitHub filters by name, every page is read, and the name is compared again. */
export async function runArtifacts(client: GitHubClient, at: TicketRef, runId: number, name: string): Promise<CiArtifact[]> {
  const artifacts = await client.paginate(client.rest.actions.listWorkflowRunArtifacts, { ...repoParams(at), run_id: runId, name, per_page: 100 });
  return artifacts.filter((a) => a.name === name).map((a) => ({ id: a.id, name: a.name, bytes: a.size_in_bytes, expired: a.expired }));
}

/** How a download is asked for: its redirect is not followed, and the body is left unread, as only the Location header counts and an answer that is no redirect may be large. */
const unfollowed = (signal: AbortSignal) => ({ redirect: "manual" as const, parseSuccessResponseBody: false, retries: 0, signal });

/** Where GitHub's API says the archive or log is: the address of the redirect `ask` is answered with, taken without following it. */
async function archiveAddress(ask: () => Promise<{ readonly status: number; readonly headers: { readonly location?: string | undefined }; readonly data: unknown }>): Promise<URL> {
  let status: number;
  let location: string | undefined;
  try {
    const answer = await ask();
    status = answer.status;
    location = answer.headers.location;
    await (answer.data as ReadableStream | null)?.cancel?.();
  } catch (error) {
    // The client's message can quote GitHub's answer. It gives a lost connection the status 500, with a cause.
    const { status: failed, cause } = error as { status?: number; cause?: unknown };
    if (failed === undefined || cause !== undefined) throw new ArtifactDownloadError(`the request to GitHub's API failed${networkCode(cause)}`);
    throw badAnswer("GitHub's API", failed);
  }
  return redirectAddress("GitHub's API", status, location);
}

/** The bytes at the address of a redirect, in the pieces they came in. */
async function piecesFrom(plainFetch: typeof fetch, address: URL, limits: DownloadLimits): Promise<readonly Uint8Array[]> {
  const pieces: Uint8Array[] = [];
  await downloadFrom(plainFetch, address, limits, (piece) => pieces.push(piece));
  return pieces;
}

/** An artifact's zip as GitHub serves it. */
export async function downloadArtifact(client: GitHubClient, plainFetch: typeof fetch, at: TicketRef, artifactId: number, limits: DownloadLimits): Promise<readonly Uint8Array[]> {
  const address = await archiveAddress(() =>
    client.request("GET /repos/{owner}/{repo}/actions/artifacts/{artifact_id}/{archive_format}", {
      ...repoParams(at),
      artifact_id: artifactId,
      archive_format: "zip",
      request: unfollowed(limits.signal),
    }),
  );
  return piecesFrom(plainFetch, address, limits);
}

/** A job's log as GitHub serves it: plain text, each line behind its time. */
export async function downloadJobLog(client: GitHubClient, plainFetch: typeof fetch, change: ChangeRef, jobId: number, limits: DownloadLimits): Promise<readonly Uint8Array[]> {
  const address = await archiveAddress(() =>
    client.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", { ...repoParams(change), job_id: jobId, request: unfollowed(limits.signal) }),
  );
  return piecesFrom(plainFetch, address, limits);
}
