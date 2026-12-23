import type { GhApiSettings, GhIssueCommentSettings, GhIssueCreateSettings } from "@zuke/gh";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** build.ts runs the build when imported, so `run` does nothing here, and gh's calls are recorded, never run. */
const gh = vi.hoisted(() => ({
  endpoints: [] as string[],
  writes: [] as string[][],
  jobs: [] as unknown[],
  urgentLabel: true,
  open: [] as Array<{ number: number; title: string; author: string }>,
  /** What `issue create` prints; an error makes it fail. */
  created: "" as string | Error,
  /** What reading the created issue answers; an error makes it fail. */
  issue: "" as string | Error,
  /** The error adding the issue to the track fails with. */
  refused: undefined as Error | undefined,
  /** The arguments of each call that adds an issue to the track. */
  added: [] as string[][],
}));

vi.mock("@zuke/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@zuke/core")>()),
  run: async () => {},
}));

vi.mock("@zuke/gh", async (importOriginal) => {
  const original = await importOriginal<typeof import("@zuke/gh")>();
  return {
    ...original,
    GhTasks: {
      ...original.GhTasks,
      api: async (endpoint: string, configure?: (s: GhApiSettings) => unknown) => {
        gh.endpoints.push(endpoint);
        if (endpoint.endsWith("/sub_issues")) {
          const settings = new original.GhApiSettings(endpoint);
          configure?.(settings);
          gh.added.push(settings.argv().slice(1));
          if (gh.refused !== undefined) throw gh.refused;
          return { stdout: "{}" };
        }
        if (/\/issues\/\d+$/.test(endpoint)) {
          if (gh.issue instanceof Error) throw gh.issue;
          return { stdout: gh.issue };
        }
        if (endpoint.includes("/labels/")) {
          if (!gh.urgentLabel) throw new Error("gh: Not Found (HTTP 404)");
          return { stdout: "{}" };
        }
        return { stdout: JSON.stringify({ jobs: gh.jobs }) };
      },
      issueListEntries: async () => gh.open,
      issueCreate: async (configure: (s: GhIssueCreateSettings) => unknown) => {
        const settings = new original.GhIssueCreateSettings();
        configure(settings);
        gh.writes.push(settings.argv().slice(1));
        if (gh.created instanceof Error) throw gh.created;
        return { stdout: gh.created };
      },
      issueComment: async (configure: (s: GhIssueCommentSettings) => unknown) => {
        const settings = new original.GhIssueCommentSettings();
        configure(settings);
        gh.writes.push(settings.argv().slice(1));
      },
    },
  };
});

const ENV: Record<string, string> = { GITHUB_REPOSITORY: "klyro-sh/klyro", GITHUB_SHA: "abc1234", GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "2" };
const job = (name: string, conclusion: string | null, runner: string | null = "GitHub Actions 1") => ({ name, conclusion, runner_name: runner, html_url: `https://github.com/job/${name}` });
const report = async (env = ENV): Promise<void> => (await import("../build.js")).reportMainFailure((name) => env[name]);

/** What the target printed, one entry per console call. */
const printed = (): string[] => [console.log, console.warn, console.error].flatMap((print) => vi.mocked(print).mock.calls.map((call) => call.join(" ")));
const ADD = ["api", "repos/klyro-sh/klyro/issues/576/sub_issues", "--method", "POST", "--field", "sub_issue_id=987654"];

describe("reportMainFailure", () => {
  beforeEach(() => {
    gh.endpoints = [];
    gh.writes = [];
    gh.open = [];
    gh.urgentLabel = true;
    gh.created = "https://github.com/klyro-sh/klyro/issues/601\n";
    gh.issue = JSON.stringify({ id: 987654, number: 601 });
    gh.refused = undefined;
    gh.added = [];
    for (const print of ["log", "warn", "error"] as const) vi.spyOn(console, print).mockReset().mockImplementation(() => {});
  });

  it("files a new ticket on the track, naming the failed and timed-out jobs and leaving out the rest", async () => {
    gh.jobs = [job("ubuntu", "success"), job("macos", "failure"), job("web", "cancelled"), job("scan", "timed_out"), job("lint", "cancelled", null), job("report", null)];
    await report();
    expect(gh.endpoints).toEqual(["repos/klyro-sh/klyro/actions/runs/7/attempts/2/jobs?per_page=100", "repos/klyro-sh/klyro/labels/klyro%3Aurgent", "repos/klyro-sh/klyro/issues/601", "repos/klyro-sh/klyro/issues/576/sub_issues"]);
    expect(gh.added).toEqual([ADD]);
    expect(printed()).toEqual([]);
    expect(gh.writes).toHaveLength(1);
    const argv = gh.writes[0] ?? [];
    expect(argv.slice(0, 2)).toEqual(["issue", "create"]);
    const text = argv.join(" ");
    expect(text).toContain("CI failed on main: macos, web, scan");
    expect(text).toContain("klyro:new");
    expect(text).toContain("klyro:urgent");
    expect(argv).not.toContain("--parent");
    expect(text).toContain("[macos](https://github.com/job/macos): failed");
    expect(text).toContain("[web](https://github.com/job/web): cancelled while it ran, most likely a timeout");
    expect(text).toContain("[scan](https://github.com/job/scan): timed out");
    expect(text).not.toContain("job/lint");
    expect(text).toContain("https://github.com/klyro-sh/klyro/actions/runs/7/attempts/2");
  });

  it.each([null, ""])("writes nothing when the only loss is a job that never got a runner (%j)", async (runner) => {
    gh.jobs = [job("ubuntu", "success"), job("macos", "cancelled", runner)];
    await report();
    expect(gh.writes).toEqual([]);
  });

  it("still files the issue when the urgent label is missing or cannot be read", async () => {
    gh.jobs = [job("macos", "failure")];
    gh.urgentLabel = false;
    await report();
    expect(gh.writes).toHaveLength(1);
    expect(gh.writes[0]?.join(" ")).toContain("klyro:new");
    expect(gh.writes[0]?.join(" ")).not.toContain("klyro:urgent");
  });

  it("comments on the open issue instead of filing a second one", async () => {
    gh.jobs = [job("macos", "failure")];
    gh.open = [
      { number: 1, title: "CI failed on main: macos", author: "someone" },
      { number: 2, title: "Another issue", author: "app/github-actions" },
      { number: 3, title: "CI failed on main: web", author: "app/github-actions" },
    ];
    await report();
    expect(gh.writes).toHaveLength(1);
    expect(gh.writes[0]?.slice(0, 3)).toEqual(["issue", "comment", "3"]);
    expect(gh.added).toEqual([]);
  });

  /** One issue filed and one warning that names it, the track and the step that failed, on one line. */
  const expectWarnedOnce = (failed: string): void => {
    expect(gh.writes.map((argv) => argv.slice(0, 2))).toEqual([["issue", "create"]]);
    expect(printed()).toEqual([`::warning::Issue #601 was filed but could not be added to klyro-sh/klyro#576: ${failed}. Add it to a track by hand.`]);
    expect(console.log).toHaveBeenCalledTimes(1);
  };

  it("keeps the one issue and warns when the track refuses it, printing nothing of gh's error", async () => {
    gh.jobs = [job("macos", "failure")];
    gh.refused = new Error("gh: Parent has 100 sub-issues\n::error::injected");
    await report();
    expect(gh.added).toEqual([ADD]);
    expectWarnedOnce("the call that adds it failed, which happens when the track is full");
    expect(printed().join("")).not.toMatch(/\n|::error::/);
  });

  it.each([
    ["the read fails", new Error("gh: HTTP 502\n::error::injected")],
    ["the answer is not JSON", "<html>"],
    ["the answer has no id", JSON.stringify({ number: 601 })],
    ["the id is zero", JSON.stringify({ id: 0 })],
    ["the id is not an integer", JSON.stringify({ id: 1.5 })],
    ["the id is text", JSON.stringify({ id: "987654" })],
  ])("keeps the one issue and warns, adding nothing, when %s", async (_what, answer) => {
    gh.jobs = [job("macos", "failure")];
    gh.issue = answer;
    await report();
    expect(gh.added).toEqual([]);
    expectWarnedOnce("its id could not be read");
  });

  it.each([
    ["another repo's issue", "https://github.com/someone/else/issues/601\n"],
    ["a longer path", "https://github.com/klyro-sh/klyro/issues/601/x\n"],
    ["nothing", ""],
  ])("warns and adds nothing when gh prints %s", async (_what, output) => {
    gh.jobs = [job("macos", "failure")];
    gh.created = output;
    await report();
    expect(gh.writes).toHaveLength(1);
    expect(gh.added).toEqual([]);
    expect(printed()).toEqual(["::warning::The issue was filed but not added to klyro-sh/klyro#576: its number could not be read. Add it to a track by hand."]);
  });

  it("fails when the issue cannot be filed", async () => {
    gh.jobs = [job("macos", "failure")];
    gh.created = new Error("gh: HTTP 500");
    await expect(report()).rejects.toThrow("gh: HTTP 500");
    expect(gh.added).toEqual([]);
  });

  it.each([
    ["Full check (macos-latest)", true],
    ["web", false],
  ])("says a macOS failure may come from an earlier merge, for that job only (%s)", async (name, noted) => {
    gh.jobs = [job(name, "failure")];
    await report();
    expect((gh.writes[0] ?? []).join(" ").includes("may come from an earlier merge")).toBe(noted);
  });

  it("refuses to run outside CI, before it calls gh", async () => {
    await expect(report({})).rejects.toThrow("GITHUB_REPOSITORY is not set");
    expect(gh.endpoints).toEqual([]);
  });
});
