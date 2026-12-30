import { describe, expect, it } from "vitest";
import type { CiJob, DefaultBranchCiRun } from "../src/codehost/codehost.js";
import { createGitHubClient } from "../src/github/client.js";
import { GitHubCodeHost } from "../src/github/codehost.js";
import { DEFAULT_BRANCH_ATTEMPTS, MACOS_JOB, rerunDefaultBranch, runnerLess } from "../src/pipeline/macos-rerun.js";
import { parseChangeRef, parseTicketRef } from "../src/refs.js";
import { FakeGitHub } from "./fake-github.js";

const job = (name: string, fields: Partial<CiJob> = {}): CiJob => ({
  name,
  status: "completed",
  conclusion: "success",
  runnerName: "GitHub Actions 1",
  steps: 9,
  url: "https://github.com/o/r/actions/runs/7/job/1",
  ...fields,
});
const lost = (fields: Partial<CiJob> = {}) => job(MACOS_JOB, { conclusion: "cancelled", runnerName: "", steps: 0, ...fields });
const UBUNTU = "Full check (ubuntu-latest)";

describe("runnerLess", () => {
  it("is true for a macOS job cancelled without a runner or a step, every other job a success", () => {
    expect(runnerLess([job(UBUNTU), job("Lint"), lost()])).toBe(true);
  });

  it("is true with a null runner name and the other jobs success or skipped", () => {
    expect(runnerLess([job(UBUNTU), job("Docs", { conclusion: "skipped" }), lost({ runnerName: null })])).toBe(true);
  });

  it("is false when the macOS job was cancelled after it ran steps", () => {
    expect(runnerLess([job(UBUNTU), lost({ steps: 3 })])).toBe(false);
  });

  it("is false when the macOS job failed with no steps", () => {
    expect(runnerLess([job(UBUNTU), lost({ conclusion: "failure" })])).toBe(false);
  });

  it("is false when the macOS job had a runner, or has not completed", () => {
    expect(runnerLess([job(UBUNTU), lost({ runnerName: "GitHub Actions 2" })])).toBe(false);
    expect(runnerLess([job(UBUNTU), lost({ status: "in_progress" })])).toBe(false);
  });

  it("is false when another job failed", () => {
    expect(runnerLess([job(UBUNTU, { conclusion: "failure" }), lost()])).toBe(false);
    expect(runnerLess([job(UBUNTU, { conclusion: "cancelled" }), lost()])).toBe(false);
  });

  it("is false when no job is named Full check (macos-latest)", () => {
    expect(runnerLess([job(UBUNTU)])).toBe(false);
    expect(runnerLess([lost({ name: "Full check (macos-14)" })])).toBe(false);
    expect(runnerLess([])).toBe(false);
  });
});

describe("GitHubCodeHost CI jobs", () => {
  const SHA = "a".repeat(40);
  const pull = parseChangeRef("o/r#10");
  const host = (gh: FakeGitHub) => new GitHubCodeHost(createGitHubClient({ outgoing: undefined, token: "t", fetch: gh.fetch, throttle: false, onWarn: () => {} }));

  it("reads the newest ci.yml run on the head, then its latest jobs", async () => {
    const gh = new FakeGitHub();
    const jobs = [{ name: MACOS_JOB, status: "completed", conclusion: "cancelled", runner_name: "", steps: 0 }];
    gh.ciRuns.push(
      { repo: "o/r", id: 7, runNumber: 40, headSha: SHA, status: "completed", attempt: 1, jobs: [] },
      { repo: "o/r", id: 9, runNumber: 41, headSha: SHA, status: "completed", attempt: 2, jobs },
      { repo: "o/r", id: 11, runNumber: 42, headSha: "b".repeat(40), status: "queued", attempt: 1, jobs: [] },
    );
    const run = await host(gh).ciJobs(pull, SHA);
    expect(run).toEqual({
      id: 9,
      status: "completed",
      attempt: 2,
      url: "https://github.com/o/r/actions/runs/9",
      jobs: [{ name: MACOS_JOB, status: "completed", conclusion: "cancelled", runnerName: "", steps: 0, url: "https://github.com/o/r/actions/runs/9/job/900" }],
    });
    const asked = gh.requests.map((r) => [r.method, r.path, new URLSearchParams(r.query)]);
    expect(asked.map(([method, path]) => `${String(method)} ${String(path)}`)).toEqual([
      "GET /repos/o/r/actions/workflows/ci.yml/runs",
      "GET /repos/o/r/actions/runs/9/jobs",
    ]);
    const [runsQuery, jobsQuery] = asked.map((a) => a[2] as URLSearchParams);
    expect(runsQuery?.get("head_sha")).toBe(SHA);
    expect(runsQuery?.get("per_page")).toBe("5");
    expect(jobsQuery?.get("filter")).toBe("latest");
    expect(jobsQuery?.get("per_page")).toBe("50");
  });

  it("leaves out a fork's run at the same commit, however new", async () => {
    const gh = new FakeGitHub();
    gh.ciRuns.push(
      { repo: "o/r", id: 9, runNumber: 41, headSha: SHA, status: "completed", attempt: 1, jobs: [] },
      { repo: "o/r", id: 12, runNumber: 50, headSha: SHA, status: "waiting", attempt: 1, headRepo: "mallory/r", jobs: [] },
    );
    expect((await host(gh).ciJobs(pull, SHA))?.id).toBe(9);
    gh.ciRuns.splice(0, 1);
    gh.requests.length = 0;
    expect(await host(gh).ciJobs(pull, SHA)).toBeUndefined();
    expect(gh.requests.map((r) => r.path)).toEqual(["/repos/o/r/actions/workflows/ci.yml/runs"]);
  });

  it("answers undefined, with no jobs read, for a head with no ci.yml run", async () => {
    const gh = new FakeGitHub();
    expect(await host(gh).ciJobs(pull, SHA)).toBeUndefined();
    expect(gh.requests.map((r) => r.path)).toEqual(["/repos/o/r/actions/workflows/ci.yml/runs"]);
  });

  it("reads the newest run a push to the default branch started, never a pull request's", async () => {
    const gh = new FakeGitHub();
    const jobs = [{ name: MACOS_JOB, status: "completed", conclusion: "cancelled", runner_name: "", steps: 0 }];
    gh.ciRuns.push(
      { repo: "o/r", id: 7, runNumber: 40, headSha: SHA, status: "completed", attempt: 1, pushedTo: "main", jobs: [] },
      { repo: "o/r", id: 9, runNumber: 41, headSha: "b".repeat(40), status: "completed", attempt: 2, pushedTo: "main", jobs },
      { repo: "o/r", id: 11, runNumber: 42, headSha: "c".repeat(40), status: "completed", attempt: 1, jobs },
      { repo: "o/r", id: 12, runNumber: 43, headSha: "d".repeat(40), status: "completed", attempt: 1, pushedTo: "next", jobs },
    );
    expect(await host(gh).defaultBranchCi(parseTicketRef("o/r#1"))).toMatchObject({
      id: 9,
      attempt: 2,
      branch: "main",
      headSha: "b".repeat(40),
      jobs: [{ name: MACOS_JOB, conclusion: "cancelled" }],
    });
    gh.ciRuns.length = 0;
    expect(await host(gh).defaultBranchCi(parseTicketRef("o/r#1"))).toBeUndefined();
  });

  it("lists the runs of pushes to a branch, and a run's jobs, with one request each and none for a commit's checks", async () => {
    const gh = new FakeGitHub();
    gh.ciRuns.push({ repo: "o/r", id: 7, runNumber: 40, headSha: SHA, status: "completed", conclusion: "success", attempt: 1, pushedTo: "main", jobs: [] });
    const { signal } = new AbortController();
    expect(await host(gh).pushRuns("o/r", "main", signal)).toEqual([{ id: 7, headSha: SHA, runNumber: 40, status: "completed", conclusion: "success" }]);
    expect(await host(gh).runJobs("o/r", 7, signal)).toEqual([]);
    expect(gh.requests.map((r) => [r.method, r.path, Object.fromEntries(new URLSearchParams(r.query))])).toEqual([
      ["GET", "/repos/o/r/actions/workflows/ci.yml/runs", { branch: "main", event: "push", per_page: "50" }],
      ["GET", "/repos/o/r/actions/runs/7/jobs", { filter: "latest", per_page: "50" }],
    ]);
  });

  it("lists no runs of pushes for a repo without a ci.yml workflow, and fails on another error", async () => {
    const answering = (status: number) =>
      new GitHubCodeHost(createGitHubClient({ outgoing: undefined, token: "t", fetch: async () => new Response(JSON.stringify({ message: "no" }), { status, headers: { "content-type": "application/json" } }), throttle: false, onWarn: () => {} }));
    const { signal } = new AbortController();
    expect(await answering(404).pushRuns("o/r", "main", signal)).toEqual([]);
    await expect(answering(403).pushRuns("o/r", "main", signal)).rejects.toThrow();
  });

  it("re-runs a run's failed jobs with one POST", async () => {
    const gh = new FakeGitHub();
    await host(gh).rerunFailedJobs(pull, 9);
    expect(gh.reruns).toEqual([9]);
    expect(gh.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /repos/o/r/actions/runs/9/rerun-failed-jobs"]);
  });
});

describe("rerunDefaultBranch", () => {
  const at = parseTicketRef("o/r#1");
  const LOST: DefaultBranchCiRun = { id: 7, status: "completed", attempt: 1, url: "https://github.com/o/r/actions/runs/7", branch: "main", headSha: "a".repeat(40), jobs: [job(UBUNTU), lost()] };
  /** One pass over `answer`, with the run ids it re-ran. */
  async function pass(answer: DefaultBranchCiRun | Error | undefined, options: { dryRun?: boolean; refuse?: Error } = {}) {
    const reruns: number[] = [];
    const said = await rerunDefaultBranch(at, {
      read: async () => {
        if (answer instanceof Error) throw answer;
        return answer;
      },
      rerun: async (_at, runId) => {
        if (options.refuse !== undefined) throw options.refuse;
        reruns.push(runId);
      },
      dryRun: options.dryRun === true,
    });
    return { ...said, reruns };
  }

  it("re-runs a run that lost only its macOS job, on any attempt below the last", async () => {
    expect(await pass(LOST)).toEqual({ action: `re-run ${MACOS_JOB} on o/r main at aaaaaaa (no runner, attempt 2 of 40)`, reruns: [7] });
    expect((await pass({ ...LOST, attempt: DEFAULT_BRANCH_ATTEMPTS - 1 })).reruns).toEqual([7]);
  });

  it("leaves alone a run still going, a passed one, a real failure and a repo with no run", async () => {
    const failed = [job(UBUNTU), job(MACOS_JOB, { conclusion: "failure" })];
    const both = [job(UBUNTU), job("web", { conclusion: "failure" }), lost()];
    for (const answer of [undefined, { ...LOST, status: "queued" }, { ...LOST, jobs: [job(UBUNTU), job(MACOS_JOB)] }, { ...LOST, jobs: failed }, { ...LOST, jobs: both }]) {
      expect(await pass(answer)).toEqual({ reruns: [] });
    }
  });

  it("stops after the last attempt with a note", async () => {
    const { note, reruns } = await pass({ ...LOST, attempt: DEFAULT_BRANCH_ATTEMPTS });
    expect(reruns).toEqual([]);
    expect(note).toContain("no runner for Full check (macos-latest) in 40 attempts; not re-run again");
  });

  it("notes a read or a re-run that fails, and only says what a dry run would do", async () => {
    expect(await pass(new Error("boom"))).toEqual({ note: "o/r: could not read its default branch's CI run (boom); read again next run", reruns: [] });
    expect(await pass(LOST, { refuse: new Error("HTTP 403") })).toEqual({ note: "o/r main at aaaaaaa: the macOS re-run failed (HTTP 403); tried again each run", once: "main-rerun-note:o/r:7:1", reruns: [] });
    expect(await pass(LOST, { dryRun: true })).toEqual({ action: `would re-run ${MACOS_JOB} on o/r main at aaaaaaa (no runner, attempt 2 of 40)`, reruns: [] });
  });
});
