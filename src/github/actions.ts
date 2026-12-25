import { ArtifactDownloadError, type CiArtifact, type CiJob, type CiJobRead, type CiRunSource, type DownloadLimits, type HeadRun } from "../codehost/codehost.js";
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

/** What an answer that is not the wanted one says: only its status, never its body. */
function badAnswer(who: string, status: number): ArtifactDownloadError {
  return new ArtifactDownloadError(status === 410 ? "it has expired (HTTP 410)" : `${who} answered HTTP ${status}`, { gone: status === 404 || status === 410 });
}

/** The code of a network error, such as ` (ECONNRESET)`; its message may hold the address, so it is left out. */
function networkCode(error: unknown): string {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && /^[A-Z_]{1,40}$/.test(code) ? ` (${code})` : "";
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
  if (status < 300 || status > 399) throw badAnswer("GitHub's API", status);
  if (location === undefined) throw new ArtifactDownloadError(`GitHub's API answered HTTP ${status} without a download address`);
  let address: URL;
  try {
    address = new URL(location);
  } catch {
    throw new ArtifactDownloadError("GitHub's API gave a download address Klyro cannot read");
  }
  if (address.protocol !== "https:") throw new ArtifactDownloadError("GitHub's API gave a download address that is not https");
  return address;
}

/** The body's bytes, in the pieces they came in; stops reading, and drops the connection, once there are more than `maxBytes`. */
async function readUpTo(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<readonly Uint8Array[]> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    let next: Awaited<ReturnType<typeof reader.read>>;
    try {
      next = await reader.read();
    } catch (error) {
      throw new ArtifactDownloadError(`the download broke off${networkCode(error)}`);
    }
    if (next.done) return chunks;
    length += next.value.byteLength;
    if (length > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ArtifactDownloadError(`the download is larger than ${maxBytes} bytes`);
    }
    chunks.push(next.value);
  }
}

/**
 * What GitHub's API redirects to on another host. That address is read with
 * `plainFetch`, never the client, so the owner's token goes only to the API,
 * and no second redirect is followed.
 */
async function downloadFrom(plainFetch: typeof fetch, address: URL, { maxBytes, signal }: DownloadLimits): Promise<readonly Uint8Array[]> {
  let response: Response;
  try {
    response = await plainFetch(address, { redirect: "manual", signal });
  } catch (error) {
    throw new ArtifactDownloadError(`the download did not start${networkCode(error)}`);
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw badAnswer("the download address", response.status);
  }
  if (response.body === null) throw new ArtifactDownloadError("the download was empty");
  return readUpTo(response.body, maxBytes);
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
  return downloadFrom(plainFetch, address, limits);
}

/** A job's log as GitHub serves it: plain text, each line behind its time. */
export async function downloadJobLog(client: GitHubClient, plainFetch: typeof fetch, change: ChangeRef, jobId: number, limits: DownloadLimits): Promise<readonly Uint8Array[]> {
  const address = await archiveAddress(() =>
    client.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", { ...repoParams(change), job_id: jobId, request: unfollowed(limits.signal) }),
  );
  return downloadFrom(plainFetch, address, limits);
}
