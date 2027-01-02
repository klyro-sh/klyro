import { describe, expect, it } from "vitest";
import { type BotReview, type GqlRollupContext, newestCheckTime, rollupChecks } from "../src/github/rollup.js";

const run = (name: string, conclusion: string | null, startedAt: string, event = "pull_request", completedAt = startedAt, workflow = 1, app = 15368): GqlRollupContext => ({
  __typename: "CheckRun",
  name,
  status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
  conclusion,
  startedAt,
  completedAt,
  checkSuite: { app: { databaseId: app }, workflowRun: { event, workflow: { databaseId: workflow } } },
});
const rollup = (state: string, nodes: GqlRollupContext[], hasNextPage = false) => ({ state, contexts: { pageInfo: { hasNextPage }, nodes } });
const review = (at: string, approved = false): BotReview => ({ at, approved });

describe("rollupChecks", () => {
  it("keeps GitHub's state when nothing failed, or when the contexts were not all read", () => {
    expect(rollupChecks({ state: "SUCCESS" }, [])).toBe("success");
    expect(rollupChecks({ state: "PENDING" }, [])).toBe("pending");
    expect(rollupChecks(null, [])).toBe("none");
    expect(rollupChecks({ state: "FAILURE" }, [])).toBe("failure");
    const superseded = [run("AI review", "CANCELLED", "2026-12-13T10:00:00Z", "pull_request_target"), run("AI review", "SUCCESS", "2026-12-13T10:01:00Z", "pull_request_target")];
    expect(rollupChecks(rollup("FAILURE", superseded, true), [])).toBe("failure");
    expect(rollupChecks(rollup("ERROR", superseded), [])).toBe("failure");
  });

  it("does not count a cancelled run when a newer run of the same name is on the head", () => {
    const nodes = [
      run("AI review", "CANCELLED", "2026-12-13T10:00:00Z", "pull_request_target"),
      run("AI review", "SUCCESS", "2026-12-13T10:01:00Z", "pull_request_target"),
      run("Full check (ubuntu-latest)", "SUCCESS", "2026-12-13T10:00:00Z"),
    ];
    expect(rollupChecks(rollup("FAILURE", nodes), [])).toBe("success");
    // The newer run still running reads as pending, and failing reads as failure.
    expect(rollupChecks(rollup("FAILURE", [nodes[0] as GqlRollupContext, run("AI review", null, "2026-12-13T10:01:00Z", "pull_request_target")]), [])).toBe("pending");
    expect(rollupChecks(rollup("FAILURE", [nodes[0] as GqlRollupContext, run("AI review", "FAILURE", "2026-12-13T10:01:00Z", "pull_request_target")]), [])).toBe("failure");
  });

  it("does not count a cancelled pull_request_target run when a bot's review on the head came after it", () => {
    const cancelled = run("AI review", "CANCELLED", "2026-12-13T10:00:00Z", "pull_request_target", "2026-12-13T10:02:00Z");
    const ok = run("Full check (ubuntu-latest)", "SUCCESS", "2026-12-13T10:00:00Z");
    expect(rollupChecks(rollup("FAILURE", [cancelled, ok]), [review("2026-12-13T10:05:00Z")])).toBe("success");
    // No review after it, or a review before it was cancelled, keeps it a failure.
    expect(rollupChecks(rollup("FAILURE", [cancelled, ok]), [])).toBe("failure");
    expect(rollupChecks(rollup("FAILURE", [cancelled, ok]), [review("2026-12-13T10:01:00Z")])).toBe("failure");
  });

  it("does not count a pull_request_target run that was cancelled after a bot approved the head during it", () => {
    const cancelled = run("AI review", "CANCELLED", "2026-12-13T10:00:00Z", "pull_request_target", "2026-12-13T10:02:00Z");
    const approval = review("2026-12-13T10:01:55Z", true);
    expect(rollupChecks(rollup("FAILURE", [cancelled]), [approval])).toBe("success");
    // Refuses: an approval from before the run, a run of another event, a run that failed, and a run with no start time.
    expect(rollupChecks(rollup("FAILURE", [cancelled]), [review("2026-12-13T09:59:59Z", true)])).toBe("failure");
    expect(rollupChecks(rollup("FAILURE", [{ ...cancelled, checkSuite: run("AI review", "CANCELLED", "2026-12-13T10:00:00Z").checkSuite ?? null }]), [approval])).toBe("failure");
    expect(rollupChecks(rollup("FAILURE", [{ ...cancelled, conclusion: "FAILURE" }]), [approval])).toBe("failure");
    expect(rollupChecks(rollup("FAILURE", [{ ...cancelled, startedAt: null }]), [approval])).toBe("failure");
  });

  it("refuses: a newer run of the same name from another workflow, App or event did not take over", () => {
    const at = "2026-12-13T10:01:00Z";
    const cancelled = run("build", "CANCELLED", "2026-12-13T10:00:00Z");
    expect(rollupChecks(rollup("FAILURE", [cancelled, run("build", "SUCCESS", at)]), [])).toBe("success");
    expect(rollupChecks(rollup("FAILURE", [cancelled, run("build", "SUCCESS", at, "pull_request", at, 2)]), [])).toBe("failure");
    expect(rollupChecks(rollup("FAILURE", [cancelled, run("build", "SUCCESS", at, "pull_request", at, 1, 7)]), [])).toBe("failure");
    expect(rollupChecks(rollup("FAILURE", [cancelled, run("build", "SUCCESS", at, "push")]), [])).toBe("failure");
  });

  it("refuses: a newer run that was skipped or neutral did not take over", () => {
    const cancelled = run("build", "CANCELLED", "2026-12-13T10:00:00Z");
    for (const conclusion of ["SKIPPED", "NEUTRAL"]) {
      expect(rollupChecks(rollup("FAILURE", [cancelled, run("build", conclusion, "2026-12-13T10:01:00Z")]), []), conclusion).toBe("failure");
    }
    // One that passed after both still did.
    expect(rollupChecks(rollup("FAILURE", [cancelled, run("build", "SKIPPED", "2026-12-13T10:01:00Z"), run("build", "SUCCESS", "2026-12-13T10:02:00Z")]), [])).toBe("success");
  });

  it("refuses: a failure the contexts read do not explain stays a failure", () => {
    const superseded = [run("AI review", "CANCELLED", "2026-12-13T10:00:00Z"), run("AI review", "SUCCESS", "2026-12-13T10:01:00Z")];
    expect(rollupChecks(rollup("FAILURE", []), [])).toBe("failure");
    expect(rollupChecks(rollup("FAILURE", [superseded[1] as GqlRollupContext]), [])).toBe("failure");
    expect(rollupChecks({ state: "FAILURE", contexts: { pageInfo: { hasNextPage: false }, nodes: [...superseded, null] } }, [])).toBe("failure");
  });

  it("refuses: a cancelled CI job with no newer run stays a failure, a review or not", () => {
    // The macOS job GitHub gave no runner: the clerk's macOS re-run needs it to read as failure.
    const macos = run("Full check (macos-latest)", "CANCELLED", "2026-12-13T10:00:00Z", "pull_request", "2026-12-13T10:15:00Z");
    expect(rollupChecks(rollup("FAILURE", [macos]), [review("2026-12-13T10:20:00Z")])).toBe("failure");
    // Any other failed conclusion is never ignored, even with a newer run of the same name.
    const failed = [run("AI review", "TIMED_OUT", "2026-12-13T10:00:00Z", "pull_request_target"), run("AI review", "SUCCESS", "2026-12-13T10:01:00Z", "pull_request_target")];
    expect(rollupChecks(rollup("FAILURE", failed), [review("2026-12-13T10:20:00Z")])).toBe("failure");
    // A failed commit status, or a context of a kind not known, keeps GitHub's failure.
    const superseded = [run("AI review", "CANCELLED", "2026-12-13T10:00:00Z", "pull_request_target"), run("AI review", "SUCCESS", "2026-12-13T10:01:00Z", "pull_request_target")];
    expect(rollupChecks(rollup("FAILURE", [...superseded, { __typename: "StatusContext", state: "FAILURE" }]), [])).toBe("failure");
    expect(rollupChecks(rollup("FAILURE", [...superseded, { __typename: "Other" }]), [])).toBe("failure");
  });
});

describe("rollupChecks with a failed proof or scenario", () => {
  const at = "2026-12-30T00:31:58Z";
  const status = (context: string, state: string): GqlRollupContext => ({ __typename: "StatusContext", context, state, createdAt: at });
  const job = (conclusion: string | null) => run("Proof (tests depend on the change)", conclusion, "2026-12-30T00:48:20Z");

  it("reads as pending while a job runs again, and as failure once it ended", () => {
    // Klyro sets the result as a commit status, or as a check run of its App.
    for (const own of [status("klyro/proof", "FAILURE"), run("klyro/proof", "FAILURE", at), status("klyro/scenario", "FAILURE")]) {
      expect(rollupChecks(rollup("FAILURE", [own, job(null)]), [])).toBe("pending");
      expect(rollupChecks(rollup("FAILURE", [own, status("ci/other", "PENDING")]), [])).toBe("pending");
      expect(rollupChecks(rollup("FAILURE", [own, job("SUCCESS")]), [])).toBe("failure");
    }
  });

  it("refuses: any other failure beside it, or a context that was not read, stays a failure", () => {
    const own = status("klyro/proof", "FAILURE");
    expect(rollupChecks(rollup("FAILURE", [own, job(null), run("Full check", "FAILURE", at)]), [])).toBe("failure");
    expect(rollupChecks(rollup("FAILURE", [own, job(null), status("ci/other", "FAILURE")]), [])).toBe("failure");
    expect(rollupChecks(rollup("FAILURE", [own, job(null), status("klyro/proof-other", "FAILURE")]), [])).toBe("failure");
    expect(rollupChecks(rollup("FAILURE", [own, job(null)], true), [])).toBe("failure");
    expect(rollupChecks(rollup("ERROR", [own, job(null)]), [])).toBe("failure");
  });

  it("refuses: a failed security or code review is a failure at once, since no check that runs can change it", () => {
    for (const context of ["klyro/security", "klyro/review"]) {
      expect(rollupChecks(rollup("FAILURE", [status(context, "FAILURE"), job(null)]), []), context).toBe("failure");
      expect(rollupChecks(rollup("FAILURE", [run(context, "FAILURE", at), status("klyro/proof", "FAILURE"), job(null)]), []), context).toBe("failure");
    }
  });
});

describe("newestCheckTime", () => {
  const done = run("test", "SUCCESS", "2026-12-13T10:00:00Z", "pull_request", "2026-12-13T10:03:00Z");
  const status: GqlRollupContext = { __typename: "StatusContext", state: "SUCCESS", createdAt: "2026-12-13T10:05:00Z" };

  it("gives the newest completion or status time", () => {
    expect(newestCheckTime(rollup("SUCCESS", [done, status]))).toBe(Date.parse("2026-12-13T10:05:00Z"));
    expect(newestCheckTime(rollup("SUCCESS", [done]))).toBe(Date.parse("2026-12-13T10:03:00Z"));
  });

  it("gives nothing when a context was not read, still runs or is of an unknown kind", () => {
    expect(newestCheckTime(null)).toBeUndefined();
    expect(newestCheckTime(rollup("SUCCESS", []))).toBeUndefined();
    expect(newestCheckTime(rollup("SUCCESS", [done], true))).toBeUndefined();
    expect(newestCheckTime(rollup("PENDING", [done, run("late", null, "2026-12-13T10:00:00Z")]))).toBeUndefined();
    expect(newestCheckTime(rollup("SUCCESS", [done, { ...status, __typename: "Other" }]))).toBeUndefined();
    expect(newestCheckTime({ state: "SUCCESS", contexts: { pageInfo: { hasNextPage: false }, nodes: [done, null] } })).toBeUndefined();
  });
});
