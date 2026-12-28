import type { GhIssueCommentSettings, GhIssueCreateSettings } from "@zuke/gh";
import { readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FAILURE_TITLE } from "../src/pipeline/main-failure.js";

/** build.ts runs the build when imported, so `run` does nothing here, and gh's calls are recorded, never run. */
const gh = vi.hoisted(() => ({
  endpoints: [] as string[],
  writes: [] as string[][],
  jobs: [] as unknown[],
  urgentLabel: true,
  open: [] as Array<{ number: number; title: string; author: string }>,
  /** Makes `issue create` fail. */
  refused: undefined as Error | undefined,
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
      api: async (endpoint: string) => {
        gh.endpoints.push(endpoint);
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
        if (gh.refused !== undefined) throw gh.refused;
        return { stdout: "https://github.com/klyro-sh/klyro/issues/601\n" };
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
describe("reportMainFailure", () => {
  beforeEach(() => {
    gh.endpoints = [];
    gh.writes = [];
    gh.open = [];
    gh.urgentLabel = true;
    gh.refused = undefined;
    for (const print of ["log", "warn", "error"] as const) vi.spyOn(console, print).mockReset().mockImplementation(() => {});
  });

  it("files one issue and does nothing after it, naming the failed and timed-out jobs and leaving out the rest", async () => {
    gh.jobs = [job("ubuntu", "success"), job("macos", "failure"), job("web", "cancelled"), job("scan", "timed_out"), job("lint", "cancelled", null), job("report", null)];
    await report();
    expect(gh.endpoints).toEqual(["repos/klyro-sh/klyro/actions/runs/7/attempts/2/jobs?per_page=100", "repos/klyro-sh/klyro/labels/klyro%3Aurgent"]);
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
    expect(gh.endpoints).toHaveLength(1);
  });

  it("fails when the issue cannot be filed", async () => {
    gh.jobs = [job("macos", "failure")];
    gh.refused = new Error("gh: HTTP 500");
    await expect(report()).rejects.toThrow("gh: HTTP 500");
  });

  it.each([
    ["Full check (macos-latest)", true],
    ["web", false],
  ])("says a macOS failure may come from an earlier merge, for that job only (%s)", async (name, noted) => {
    gh.jobs = [job(name, "failure")];
    await report();
    expect((gh.writes[0] ?? []).join(" ").includes("may come from an earlier merge")).toBe(noted);
  });

  it("names no track in the build, and files the title the clerk looks for", async () => {
    const build = await readFile(new URL("../build.ts", import.meta.url), "utf8");
    expect(build).not.toMatch(/sub_issues|MAIN_FAILURE_TRACK/);
    expect((await import("../build.js")).MAIN_FAILURE_TITLE).toBe(FAILURE_TITLE);
  });

  it("refuses to run outside CI, before it calls gh", async () => {
    await expect(report({})).rejects.toThrow("GITHUB_REPOSITORY is not set");
    expect(gh.endpoints).toEqual([]);
  });
});
