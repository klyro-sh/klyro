import { describe, expect, it } from "vitest";
import type { CiJob } from "../src/codehost/codehost.js";
import { createGitHubClient } from "../src/github/client.js";
import { GitHubCodeHost } from "../src/github/codehost.js";
import { MACOS_JOB, runnerLess } from "../src/pipeline/macos-rerun.js";
import { parseChangeRef } from "../src/refs.js";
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
  const host = (gh: FakeGitHub) => new GitHubCodeHost(createGitHubClient({ token: "t", fetch: gh.fetch, throttle: false, onWarn: () => {} }));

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

  it("re-runs a run's failed jobs with one POST", async () => {
    const gh = new FakeGitHub();
    await host(gh).rerunFailedJobs(pull, 9);
    expect(gh.reruns).toEqual([9]);
    expect(gh.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /repos/o/r/actions/runs/9/rerun-failed-jobs"]);
  });
});
