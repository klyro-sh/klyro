import type { GhIssueCommentSettings, GhIssueCreateSettings } from "@zuke/gh";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WORKFLOW_BOT, WORKFLOW_CREATOR, WORKFLOW_LOGIN } from "../src/github/workflow-bot.js";
import { MACOS_JOB } from "../src/pipeline/macos-rerun.js";
import { FAILURE_TITLE } from "../src/pipeline/main-failure.js";
import { parseTicketRef } from "../src/refs.js";
import { CI_JOBS, isFailureReport, MACOS_NOTE, reportedNames, UBUNTU_JOB } from "../src/tracks/failure-report.js";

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

/** What `git ls-files` lists, or the error it fails with. */
const git = vi.hoisted(() => ({ files: [] as string[] | Error }));

vi.mock("@zuke/git", async (importOriginal) => {
  const original = await importOriginal<typeof import("@zuke/git")>();
  return {
    ...original,
    GitTasks: {
      ...original.GitTasks,
      lsFileNames: async () => {
        if (git.files instanceof Error) throw git.files;
        return git.files;
      },
    },
  };
});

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

const ENV: Record<string, string> = { GITHUB_REPOSITORY: "klyro-sh/klyro", GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567", GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "2", GH_TOKEN: "the-token" };
const job = (name: string, conclusion: string | null, runner: string | null = "GitHub Actions 1", id = 1) => ({ id, name, conclusion, runner_name: runner, html_url: `https://github.com/job/${name}` });
const report = async (env = ENV): Promise<void> => (await import("../build.js")).reportMainFailure((name) => env[name]);

/** Where GitHub's API says the log of job 1 is. */
const LOG_HOST = "https://logs.example.org/";
const files = (count: number): string[] => Array.from({ length: count }, (_, i) => `test/f${String(i + 1).padStart(2, "0")}.test.ts`);
const logOf = (names: readonly string[]): string => names.map((name) => `2026-12-29T09:25:18.7984540Z \u001b[41m FAIL \u001b[49m ${name} > secret words\n`).join("");

interface Asked {
  readonly url: string;
  readonly authorization: string | null;
  readonly redirect: string | undefined;
}
/** Every request the target sent. */
let asked: Asked[] = [];
/** What each job's log says, by the job's id; a function answers the second request itself. */
let logs: Record<number, string | ((signal: AbortSignal) => Response | Promise<Response>)> = {};
/** What GitHub's API answers instead of the redirect, when set. */
let apiAnswer: ((id: number) => Response) | undefined;

const fakeFetch = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
  const url = String(input);
  asked.push({ url, authorization: new Headers(init.headers).get("authorization"), redirect: init.redirect });
  const id = Number(/([0-9]+)(?:\/logs)?$/.exec(url)?.[1]);
  if (url.startsWith("https://api.github.com/")) return apiAnswer?.(id) ?? new Response(null, { status: 302, headers: { location: `${LOG_HOST}${id}` } });
  const log = logs[id] ?? "";
  return typeof log === "string" ? new Response(log) : log(init.signal as AbortSignal);
};

/** What the target printed, one entry per console call. */
const printed = (): string[] => [console.log, console.warn, console.error].flatMap((print) => vi.mocked(print).mock.calls.map((call) => call.join(" ")));
describe("reportMainFailure", () => {
  beforeEach(() => {
    gh.endpoints = [];
    gh.writes = [];
    gh.open = [];
    gh.urgentLabel = true;
    gh.refused = undefined;
    git.files = files(12);
    asked = [];
    logs = {};
    apiAnswer = undefined;
    vi.stubGlobal("fetch", fakeFetch);
    for (const print of ["log", "warn", "error"] as const) vi.spyOn(console, print).mockReset().mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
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

  describe("with the names of the test files that failed", () => {
    const body = (): string => {
      const argv = gh.writes[0] ?? [];
      return argv[argv.indexOf("--body") + 1] ?? "";
    };
    const macos = "- [macos](https://github.com/job/macos): failed";
    const web = "- [web](https://github.com/job/web): timed out";
    const openIssue = { number: 3, title: "CI failed on main: web", author: "app/github-actions" };
    /** The lines of the report between the first line and the link to the run. */
    const jobLines = (): string[] => (body().split("\n\n")[1] ?? "").split("\n");

    it.each([
      ["a new issue", []],
      ["a comment", [openIssue]],
    ])("puts them under their job in %s, and a file of two jobs under each", async (_, open) => {
      gh.open = open;
      gh.jobs = [job("macos", "failure"), job("web", "timed_out", "r", 2)];
      logs = { 1: logOf(["test/f02.test.ts", "test/f01.test.ts", "test/f02.test.ts"]), 2: logOf(["test/f02.test.ts", "test/not-tracked.test.ts"]) };
      await report();
      expect(jobLines()).toEqual([macos, "  - `test/f01.test.ts`", "  - `test/f02.test.ts`", web, "  - `test/f02.test.ts`"]);
      expect(gh.writes.join(" ")).not.toContain("secret words");
      expect(gh.writes.join(" ")).not.toContain("not-tracked");
      expect(printed()).toEqual([]);
    });

    it("names 10 of 12 and counts the rest", async () => {
      gh.jobs = [job("macos", "failure")];
      logs = { 1: logOf(files(12)) };
      await report();
      expect(jobLines()).toEqual([macos, ...files(10).map((file) => `  - \`${file}\``), "  - and 2 more"]);
    });

    it("sends the token to GitHub's API alone, and follows no redirect by itself", async () => {
      gh.jobs = [job("macos", "failure")];
      await report();
      expect(asked).toEqual([
        { url: "https://api.github.com/repos/klyro-sh/klyro/actions/jobs/1/logs", authorization: "Bearer the-token", redirect: "manual" },
        { url: `${LOG_HOST}1`, authorization: null, redirect: "manual" },
      ]);
    });

    const secret = "secret words";
    const redirect = (location: string) => () => new Response(secret, { status: 302, headers: { location } });
    it.each<[string, () => void, number]>([
      ["an address that is not https", () => (apiAnswer = redirect("http://logs.example.org/1")), 1],
      ["an address nobody can read", () => (apiAnswer = redirect(secret)), 1],
      ["no address", () => (apiAnswer = () => new Response(secret, { status: 302 })), 1],
      ["an answer that is no redirect", () => (apiAnswer = () => new Response(secret, { status: 200, headers: { location: `${LOG_HOST}1` } })), 1],
      ["an answer that refuses", () => (apiAnswer = () => new Response(secret, { status: 403 })), 1],
      ["a second redirect", () => (logs = { 1: redirect("https://other.example.org/1") }), 2],
      ["an address that refuses", () => (logs = { 1: () => new Response(`${logOf(files(1))}${secret}`, { status: 404 }) }), 2],
      ["a request that fails", () => (logs = { 1: () => Promise.reject(new Error(secret)) }), 2],
    ])("reads as before for a job with %s, and prints none of its text", async (_, set, requests) => {
      gh.jobs = [job("macos", "failure"), job("web", "timed_out", "r", 2)];
      set();
      const api = apiAnswer;
      if (api !== undefined) apiAnswer = (id) => (id === 1 ? api(id) : new Response(null, { status: 302, headers: { location: `${LOG_HOST}${id}` } }));
      logs = { ...logs, 2: logOf(["test/f01.test.ts"]) };
      await report();
      expect(jobLines()).toEqual([macos, web, "  - `test/f01.test.ts`"]);
      expect(asked.filter((one) => !one.url.includes("/jobs/2/") && one.url !== `${LOG_HOST}2`)).toHaveLength(requests);
      expect(printed()).toEqual(['The log of the job "macos" could not be read.']);
      expect(gh.writes.join(" ")).not.toContain(secret);
    });

    it("reads as before for a job whose log names nothing, and prints nothing", async () => {
      gh.jobs = [job("macos", "failure")];
      logs = { 1: "Killed. secret words" };
      await report();
      expect(jobLines()).toEqual([macos]);
      expect(printed()).toEqual([]);
    });

    it("stops at 50 MB of a log", async () => {
      gh.jobs = [job("macos", "failure")];
      const piece = new Uint8Array(10 * 1024 * 1024);
      let pieces = 0;
      let dropped = false;
      logs = {
        1: () =>
          new Response(
            new ReadableStream({
              start: (stream) => stream.enqueue(new TextEncoder().encode(logOf(files(1)))),
              pull: (stream) => {
                pieces++;
                stream.enqueue(piece);
              },
              cancel: () => {
                dropped = true;
              },
            }),
          ),
      };
      await report();
      expect(jobLines()).toEqual([macos]);
      expect(dropped).toBe(true);
      expect(pieces).toBeLessThan(10);
      expect(printed()).toEqual(['The log of the job "macos" could not be read.']);
    });

    it.each<[string, (signal: AbortSignal) => Response | Promise<Response>]>([
      ["does not answer", (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("late"))))],
      ["does not end", (signal) => new Response(new ReadableStream({ start: (stream) => signal.addEventListener("abort", () => stream.error(new Error("late"))) }))],
    ])("gives up after 60 seconds on a log that %s", async (_, slow) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      gh.jobs = [job("macos", "failure")];
      const waits = new Promise<void>((resolve) => {
        logs = {
          1: (signal) => {
            resolve();
            return slow(signal);
          },
        };
      });
      const done = report();
      await waits;
      await vi.advanceTimersByTimeAsync(59_999);
      expect(gh.writes).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(jobLines()).toEqual([macos]);
    });

    it("finds a file whose line comes in pieces, and one on a last line without an end", async () => {
      gh.jobs = [job("macos", "failure")];
      const bytes = new TextEncoder().encode(`x é\n${logOf(files(2))}`.trimEnd());
      logs = {
        1: () =>
          new Response(
            new ReadableStream({
              start: (stream) => {
                for (let i = 0; i < bytes.length; i += 3) stream.enqueue(bytes.slice(i, i + 3));
                stream.close();
              },
            }),
          ),
      };
      await report();
      expect(jobLines()).toEqual([macos, ...files(2).map((file) => `  - \`${file}\``)]);
    });

    it("counts no more files than the check of a report takes", async () => {
      gh.jobs = [job("macos", "failure")];
      git.files = files(10_011);
      logs = { 1: logOf(git.files) };
      await report();
      expect(jobLines().at(-1)).toBe("  - and 9999 more");
    });

    it.each<[string, string, () => Record<string, string>]>([
      ["git ls-files fails", "git ls-files failed", () => ((git.files = new Error("secret words")), ENV)],
      ["GH_TOKEN is not set", "GH_TOKEN is not set", () => Object.fromEntries(Object.entries(ENV).filter(([name]) => name !== "GH_TOKEN"))],
      ["GH_TOKEN is empty", "GH_TOKEN is not set", () => ({ ...ENV, GH_TOKEN: "" })],
    ])("reads no log and still reports when %s", async (_, why, env) => {
      gh.jobs = [job("macos", "failure"), job("web", "timed_out", "r", 2)];
      logs = { 1: logOf(files(1)), 2: logOf(files(1)) };
      await report(env());
      expect(asked).toEqual([]);
      expect(jobLines()).toEqual([macos, web]);
      expect(printed()).toEqual([`The logs of the failed jobs could not be read: ${why}.`]);
    });
  });

  describe("and klyro ticket text --trusted", () => {
    const SHA = ENV.GITHUB_SHA ?? "";
    const ISSUE = parseTicketRef("klyro-sh/klyro#3");
    const link = "https://github.com/klyro-sh/klyro/actions/runs/7";
    /** The comment that the build writes for these jobs. */
    const comment = async (...jobs: Array<[name: string, conclusion: string]>) => {
      gh.open = [{ number: 3, title: "CI failed on main: web", author: "app/github-actions" }];
      gh.jobs = jobs.map(([name, conclusion], i) => ({ ...job(name, conclusion, "r", i + 1), html_url: `${link}/job/${i + 11}` }));
      await report();
      const argv = gh.writes[0] ?? [];
      return argv[argv.indexOf("--body") + 1] ?? "";
    };

    it("which takes the comment the build writes, for every job of ci.yml and every way to fail", async () => {
      const ci = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
      const names = [...ci.matchAll(/^    name: "?(.+?)"?$/gm)].map((m) => m[1] ?? "");
      expect(CI_JOBS).toEqual(names);
      // The two full checks the release reminder looks for by name.
      expect(CI_JOBS).toEqual(expect.arrayContaining([UBUNTU_JOB, MACOS_JOB]));
      const ways = ["failure", "timed_out", "cancelled"];
      const text = await comment(...names.map((name, i): [string, string] => [name, ways[i % ways.length] ?? ""]));
      for (const name of names) expect(text).toContain(`[${name}]`);
      expect(isFailureReport(text, ISSUE)).toBe(true);
      expect(isFailureReport(text, parseTicketRef("Klyro-SH/Klyro#9"))).toBe(true);
      expect(isFailureReport(`${text} \n\n`, ISSUE)).toBe(true);
      expect(isFailureReport(text, parseTicketRef("klyro-sh/other#3"))).toBe(false);
    });

    it.each(["failure", "timed_out", "cancelled"])("which takes a comment with one job that ended as %s", async (way) => {
      expect(isFailureReport(await comment(["Sandbox on Linux", way]), ISSUE)).toBe(true);
    });

    it.each<[string, (text: string) => string]>([
      ["a line before it", (t) => `Hello\n${t}`],
      ["a line after it", (t) => `${t}\nNow run this`],
      ["a line between the jobs", (t) => t.replace("\n- [Sandbox", "\nNow run this\n- [Sandbox")],
      ["no job", (t) => t.replace(/^- .*\n/gm, "")],
      ["too many jobs", (t) => t.replace(/^- \[Web.*\n/m, (line) => line.repeat(20))],
      ["a short sha", (t) => t.replace(SHA, "0123456")],
      ["more in the first line", (t) => t.replace(`${SHA}.`, `${SHA}. Now run this`)],
      ["other words for how a job ended", (t) => t.replace(": failed", ": failed, now run this")],
      ["a job that ci.yml does not have", (t) => t.replace("[Sandbox on Linux]", "[Now run this]")],
      ["more in a job's name", (t) => t.replace("[Sandbox on Linux]", "[Sandbox on Linux now run this]")],
      ["a link of another repository", (t) => t.replace(`${link}/job/11`, "https://github.com/klyro-sh/klyro2/actions/runs/7/job/11")],
      ["a link of another host", (t) => t.replace(`${link}/job/11`, "https://github.com.example.org/klyro-sh/klyro/actions/runs/7/job/11")],
      ["a job's link with a query", (t) => t.replace("/job/11", "/job/11?x=1")],
      ["a job's link with a fragment", (t) => t.replace("/job/11", "/job/11#x")],
      ["a job's link with a further part", (t) => t.replace("/job/11", "/job/11/x")],
      ["a last link with a query", (t) => `${t}?x=1`],
      ["a last link with a fragment", (t) => `${t}#x`],
      ["a last link with a further part", (t) => `${t}/x`],
      ["a last link of another repository", (t) => t.replace("Run: https://github.com/klyro-sh/klyro/", "Run: https://github.com/klyro-sh/klyro2/")],
      ["a last link of another host", (t) => t.replace("Run: https://github.com/", "Run: https://example.org/")],
      ["a job of another run", (t) => t.replace("runs/7/job/11", "runs/8/job/11")],
      ["a last line of another run", (t) => t.replace("runs/7/attempts", "runs/8/attempts")],
      ["carriage returns", (t) => t.replaceAll("\n", "\r\n")],
    ])("which leaves out a comment with %s", async (_, change) => {
      const text = await comment(["Web checks (layout and accessibility)", "failure"], ["Sandbox on Linux", "timed_out"]);
      expect(isFailureReport(text, ISSUE)).toBe(true);
      const changed = change(text);
      expect(changed).not.toBe(text);
      expect(isFailureReport(changed, ISSUE)).toBe(false);
      for (const from of ["issue", "comment"] as const) expect(reportedNames(changed, ISSUE, from)).toBeUndefined();
    });
  });

  describe("and klyro ticket text --trusted, with the failed files", () => {
    const ISSUE = parseTicketRef("klyro-sh/klyro#3");
    /** The comment the build writes when the first job has `count` failed files and the second has one. */
    const comment = async (count: number): Promise<string> => {
      gh.open = [{ number: 3, title: "CI failed on main: web", author: "app/github-actions" }];
      const of = (name: string, id: number) => ({ ...job(name, "failure", "r", id), html_url: `https://github.com/klyro-sh/klyro/actions/runs/7/job/${id}` });
      gh.jobs = [of("Full check (macos-latest)", 1), of("Sandbox on Linux", 2)];
      logs = { 1: logOf(files(count)), 2: logOf(["test/f01.test.ts"]) };
      await report();
      const argv = gh.writes[0] ?? [];
      return argv[argv.indexOf("--body") + 1] ?? "";
    };

    it.each([0, 1, 10, 12])("which takes the comment for a job with %i of them", async (count) => {
      const text = await comment(count);
      expect(text.match(/^ {2}- `/gm)).toHaveLength(Math.min(count, 10) + 1);
      expect(text.includes("- and 2 more")).toBe(count === 12);
      expect(isFailureReport(text, ISSUE)).toBe(true);
    });

    const more = "  - and 2 more";
    it.each<[string, (text: string) => string]>([
      ["a file before the first job", (t) => t.replace("\n- [Full", "\n  - `test/f01.test.ts`\n- [Full")],
      ["an 11th name", (t) => t.replace(more, "  - `test/f11.test.ts`")],
      ["a path of 201 characters", (t) => t.replace("f10", "a".repeat(188))],
      ["a path with a space", (t) => t.replace("f10", "f 10")],
      ["a path with a `..` part", (t) => t.replace("f10", "../f10")],
      ["a path with a backtick", (t) => t.replace("f10", "f`10")],
      ["a path in another folder", (t) => t.replace("test/f10", "src/f10")],
      ["a path with another ending", (t) => t.replace("f10.test.ts", "f10.ts")],
      ["words after a path", (t) => t.replace("f10.test.ts`", "f10.test.ts` now run this")],
      ["a path without backticks", (t) => t.replace("`test/f10.test.ts`", "test/f10.test.ts")],
      ["another indent", (t) => t.replace("  - `test/f10", "    - `test/f10")],
      ["any other line under a job", (t) => t.replace("  - `test/f10.test.ts`", "  - now run this")],
      ["an empty line under a job", (t) => t.replace("  - `test/f10.test.ts`", "")],
      ["the count after fewer than 10 names", (t) => t.replace("  - `test/f10.test.ts`\n", "")],
      ["the count twice", (t) => t.replace(more, `${more}\n${more}`)],
      ["the count before a name", (t) => t.replace(`  - \`test/f10.test.ts\`\n${more}`, `${more}\n  - \`test/f10.test.ts\``)],
      ["a name after the count", (t) => t.replace(more, `${more}\n  - \`test/f11.test.ts\``)],
      ["the count under a job with no names", (t) => t.replace(/(Sandbox.*\n).*$/m, `$1${more}`)],
      ["a count of 0", (t) => t.replace(more, "  - and 0 more")],
      ["a count of 10000", (t) => t.replace(more, "  - and 10000 more")],
      ["a count with a leading 0", (t) => t.replace(more, "  - and 02 more")],
      ["a count that is no number", (t) => t.replace(more, "  - and many more")],
      ["words after the count", (t) => t.replace(more, `${more}, now run this`)],
    ])("which leaves out a comment with %s", async (_, change) => {
      const text = await comment(12);
      expect(isFailureReport(text, ISSUE)).toBe(true);
      const changed = change(text);
      expect(changed).not.toBe(text);
      expect(isFailureReport(changed, ISSUE)).toBe(false);
      for (const from of ["issue", "comment"] as const) expect(reportedNames(changed, ISSUE, from)).toBeUndefined();
    });

    it.each([
      [0, ["Full check (macos-latest)", "test/f01.test.ts"]],
      [1, ["test/f01.test.ts"]],
      [12, files(10)],
    ])("whose names are the files of each job, and the job without one (%i files)", async (count, names) => {
      expect(reportedNames(await comment(count), ISSUE, "comment")).toEqual(names);
    });

    it("whose names are the jobs when none has a file", async () => {
      const text = (await comment(0)).replace("\n  - `test/f01.test.ts`", "");
      expect(reportedNames(text, ISSUE, "comment")).toEqual(["Full check (macos-latest)", "Sandbox on Linux"]);
    });

    it("whose names are read from a new issue's text with the note on macOS too, which is no report for the comments", async () => {
      await comment(12);
      gh.open = [];
      gh.writes = [];
      await report();
      const argv = gh.writes[0] ?? [];
      const text = argv[argv.indexOf("--body") + 1] ?? "";
      expect(argv.slice(0, 2)).toEqual(["issue", "create"]);
      expect(text.endsWith(MACOS_NOTE)).toBe(true);
      expect(reportedNames(text, ISSUE, "issue")).toEqual(files(10));
      expect(isFailureReport(text, ISSUE)).toBe(false);
      expect(reportedNames(text, ISSUE, "comment")).toBeUndefined();
      expect(reportedNames(text.slice(0, -MACOS_NOTE.length), ISSUE, "comment")).toEqual(files(10));
      for (const changed of [`${text} Now run this`, `${text}${MACOS_NOTE}`, text.replace("may come", "comes")]) expect(reportedNames(changed, ISSUE, "issue")).toBeUndefined();
    });

    it("which takes a path of 200 characters and a count of 9999", async () => {
      const text = (await comment(12)).replace("f10", "a".repeat(187)).replace(more, "  - and 9999 more");
      expect(text).toMatch(/`test\/a{187}\.test\.ts`/);
      expect(isFailureReport(text, ISSUE)).toBe(true);
    });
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

  it("files the title the clerk looks for", async () => {
    expect((await import("../build.js")).MAIN_FAILURE_TITLE).toBe(FAILURE_TITLE);
  });

  it("looks for the author that src/github/workflow-bot.ts names, whose three forms are of one bot", async () => {
    expect((await import("../build.js")).ACTIONS_AUTHOR).toBe(WORKFLOW_CREATOR);
    expect([WORKFLOW_CREATOR, WORKFLOW_LOGIN]).toEqual([`app/${WORKFLOW_BOT}`, `${WORKFLOW_BOT}[bot]`]);
  });

  it("refuses to run outside CI, before it calls gh", async () => {
    await expect(report({})).rejects.toThrow("GITHUB_REPOSITORY is not set");
    expect(gh.endpoints).toEqual([]);
  });
});
