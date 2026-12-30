/**
 * `klyro check scan --change` and `klyro check report --change`
 * (klyro-sh/klyro#844): the quality gate on a pull request of the triage's,
 * named by itself. The tests hold each refusal and that it writes nothing,
 * and that the results are those of a ticket's pull request.
 */
import { generateKeyPairSync } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import type { Runner, RunResult } from "../src/exec.js";
import { ChangeRefError } from "../src/github/refs.js";
import { CHECK_CHANGE_TRIAGE_ONLY } from "../src/owner-only.js";
import { saveScan, scanFile, type ScanRecord } from "../src/quality/scan.js";
import { FakeGitHub, type FakePull } from "./fake-github.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const MB = "c".repeat(40);
const LATER = "e".repeat(40);
const CHANGE = "o/r#10";
const LINK = "https://github.com/o/r/pull/10";
const ESC = "\u001b";
const TRIAGE = { KLYRO_ROLE: "triage", KLYRO_SESSION: "klyro-triage", KLYRO_REF: "friction" };
const OWNER = {};
const SECURITY = "klyro/security";
const REVIEW = "klyro/review";

type Env = Readonly<Record<string, string>>;

interface Options {
  readonly env?: Env;
  readonly pull?: Partial<FakePull>;
  /** What `triage-changes.json` names; o/r#10 when omitted, no file when null. */
  readonly recorded?: readonly string[] | null;
  /** Changes what git answers; the usual answer when it gives undefined. */
  readonly git?: (command: string) => Partial<RunResult> | undefined;
}

/** What a git call does, without the options Klyro puts before it. */
function gitCommand(args: readonly string[]): string {
  let at = 0;
  for (;;) {
    if (args[at] === "-c") at += 2;
    else if (args[at]?.startsWith("--git-dir=") === true || args[at]?.startsWith("--work-tree=") === true) at += 1;
    else return args.slice(at).join(" ");
  }
}

/** A branch that changes one file since MB, and Klyro's clone and copy of it. */
function usualGit(command: string): Partial<RunResult> {
  if (command === "remote get-url origin") return { stdout: "git@github.com:o/r.git\n" };
  if (command === "symbolic-ref --short refs/remotes/origin/HEAD") return { stdout: "origin/main\n" };
  if (command === "rev-parse HEAD") return { stdout: `${HEAD}\n` };
  if (command.startsWith("rev-parse --verify")) return command.endsWith(" refs/remotes/origin/main^{commit}") ? { stdout: `${MB}\n` } : { code: 1 };
  if (command === `merge-base origin/main ${HEAD}`) return { stdout: `${MB}\n` };
  if (command.startsWith("diff --name-only")) return { stdout: "src/a.ts\0" };
  if (command.startsWith("diff ")) return { stdout: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,0 +2 @@\n+a\n" };
  return {};
}

async function world(options: Options = {}) {
  const gh = new FakeGitHub();
  gh.addIssue("o/r#2");
  const pull = gh.addPull(CHANGE, { gate: "none", headRefName: "fix/cause", headRefOid: HEAD, closes: ["o/r#2"], body: "Fixes F-1a2b3c.\n\nCloses o/r#2", ...options.pull });
  const paths = await tempPaths();
  const home = await tempDir();
  const outside = await tempDir();
  const record = join(paths.stateDir, "triage-changes.json");
  if (options.recorded !== null) {
    const changes = (options.recorded ?? [CHANGE]).map((change) => ({ change, at: "2026-12-26T10:00:00.000Z", by: "triage" }));
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(record, JSON.stringify({ version: 1, changes }));
  }
  /** The folder of each git call. */
  const gitFolders: Array<string | undefined> = [];
  const run: Runner = async (program, args, runOptions) => {
    if (program === "git") gitFolders.push(runOptions?.cwd);
    const command = gitCommand(args);
    const answer = program === "git" ? (options.git?.(command) ?? usualGit(command)) : { stdout: args.includes("--version") || args[0] === "version" ? "1.0\n" : program === "gitleaks" ? "[]" : '{"results":[]}' };
    return { code: 0, stdout: "", stderr: "", ...answer };
  };
  /** Changes the pull request between the first read of it and the next one. */
  const between: { change?: () => void } = {};
  /** Answers every read of the pull request with a 403. */
  const reads = { fail: false, count: 0 };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "GET" && new URL(String(input)).pathname === "/repos/o/r/pulls/10") {
      if (reads.fail) return Response.json({ message: `zz-no${ESC}[2J` }, { status: 403 });
      if (reads.count === 1) between.change?.();
      reads.count += 1;
    }
    return gh.fetch(input, init);
  }) as typeof globalThis.fetch;
  let output = "";
  const klyro = async (env: Env, ...argv: string[]) => {
    output = "";
    let failed = false;
    // A folder that is no git checkout.
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(outside);
    try {
      const program = buildProgram({
        env: { GITHUB_TOKEN: "zz-owner-token", ...env }, paths, run, home, interactive: async () => 0, github: { fetch, throttle: false }, clock: new FakeClock(),
        out: (text) => {
          output += text;
        },
        fail: () => {
          failed = true;
        },
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", "check", ...argv]);
    } finally {
      cwd.mockRestore();
    }
    return { output, failed };
  };
  const env = options.env ?? TRIAGE;
  const file = async (list: readonly unknown[] = [], reviewedHead = HEAD) => {
    const path = join(outside, `f-${Math.random().toString(16).slice(2)}.json`);
    await writeFile(path, JSON.stringify({ version: 1, reviewedHead, findings: list }));
    return path;
  };
  const scan = (change = CHANGE, ...rest: string[]) => klyro(env, "scan", "--change", change, ...rest);
  const report = (kind: string, path: string, change = CHANGE, ...rest: string[]) => klyro(env, "report", "--change", change, "--kind", kind, "--file", path, ...rest);
  return { gh, pull, body: pull.body, paths, home, outside, record, gitFolders, between, reads, klyro, file, scan, report };
}

type World = Awaited<ReturnType<typeof world>>;

afterEach(() => vi.restoreAllMocks());

async function failure(run: Promise<unknown>): Promise<string> {
  const error = await run.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message;
}

const savedScan = (w: World) => readFile(scanFile(w.paths.stateDir, "o/r", HEAD), "utf8").catch(() => undefined);

async function nothingWritten(w: World): Promise<void> {
  expect(w.pull.body).toBe(w.body);
  expect(w.gh.statuses).toEqual([]);
  expect(w.gh.requests.filter((r) => r.method !== "GET" && r.path !== "/graphql")).toEqual([]);
  expect(await savedScan(w)).toBeUndefined();
}

/** Runs the scan and both reports, each of which must be refused with a text that `check` takes. */
async function allRefused(make: () => Promise<World>, check: (message: string, w: World) => void): Promise<void> {
  const runs: Array<(w: World) => Promise<unknown>> = [(w) => w.scan(), async (w) => w.report("security", await w.file()), async (w) => w.report("review", await w.file())];
  for (const run of runs) {
    const w = await make();
    check(await failure(run(w)), w);
    await nothingWritten(w);
  }
}

const SCANNED: ScanRecord = {
  version: 1, repo: "o/r", head: HEAD, base: "origin/main", mergeBase: MB, at: "2026-12-10T12:00:00.000Z",
  tools: [
    { tool: "gitleaks", status: "ran", detail: "0 findings", findings: [] },
    { tool: "semgrep", status: "ran", detail: "0 findings", findings: [] },
  ],
};
const UNSETTLED: ScanRecord = {
  ...SCANNED,
  tools: [{ tool: "semgrep", status: "ran", detail: "1 finding", findings: [{ tool: "semgrep", rule: "exec", severity: "high", file: "src/a.ts", line: 2, message: "shell" }] }],
};
const FINDING = {
  id: "R1", severity: "high", file: "src/a.ts", line: 2, title: "Shell injection", scenario: "A branch named x;rm runs rm.", confidence: "high", verdict: "confirmed",
  disposition: { kind: "fixed", commit: HEAD.slice(0, 7) },
};
const deferredTo = (issue: unknown, over: Record<string, unknown> = {}, reason = "Needs its own issue, see there.") => ({ ...FINDING, ...over, disposition: { kind: "deferred", reason, issue } });

/** Ticket o/r#2's worktree and its record in Klyro's clone, as git writes them. */
async function worktree(w: World): Promise<string> {
  const dir = join(w.paths.stateDir, "worktrees", "o", "r", "2");
  const admin = join(w.paths.stateDir, "repos", "o", "r", ".git", "worktrees", "2");
  await mkdir(admin, { recursive: true });
  await mkdir(dir, { recursive: true });
  await writeFile(join(admin, "gitdir"), `${dir}/.git\n`);
  await writeFile(join(admin, "commondir"), "../..\n");
  await writeFile(join(dir, ".git"), `gitdir: ${admin}\n`);
  return dir;
}

describe("klyro check scan --change", () => {
  it.each([CHANGE, LINK])("scans the head GitHub names against the pull request's base, with no git in the current folder (%s)", async (change) => {
    const w = await world();
    const done = await w.scan(change);
    expect(done.output).toContain("Scanned o/r at aaaaaaa against origin/main (merge-base ccccccc).");
    expect(done.failed).toBe(false);
    expect(w.gitFolders.length).toBeGreaterThan(0);
    for (const folder of w.gitFolders) expect(folder).toBe(join(w.paths.stateDir, "checked", "o"));
    const byChange = JSON.parse((await savedScan(w)) ?? "") as ScanRecord;

    const other = await world({ env: OWNER });
    await other.klyro(OWNER, "scan", "--dir", await worktree(other));
    const byWorktree = JSON.parse((await savedScan(other)) ?? "") as ScanRecord;
    expect({ ...byChange, at: "" }).toEqual({ ...byWorktree, at: "" });
    expect(byChange.tools.map((t) => t.status)).toEqual(["ran", "ran", "skipped", "ran", "skipped"]);
  });

  it("says what to do about a head GitHub does not have, without naming the worker's push", async () => {
    const w = await world({ git: (command) => (command.startsWith("cat-file") ? { code: 1 } : undefined) });
    const message = await failure(w.scan());
    expect(message).toContain("GitHub's o/r has no commit aaaaaaa; GitHub named it as the pull request's head, so run this again");
    expect(message).not.toContain("klyro worker push");
    expect(await failure(w.report("review", await w.file()))).toBe(message);
    await nothingWritten(w);
  });

  it("names the pull request's base branch when it is not found, escaped, and never --base", async () => {
    const branch = `ma${ESC}in`;
    const w = await world({ pull: { baseRefName: branch, defaultBranch: branch } });
    const message = await failure(w.scan());
    expect(message).toContain("the pull request goes into ma\\u001bin, which is not one of the branches fetched from GitHub");
    expect(message).not.toContain("--base");
    expect(message).not.toContain(ESC);
    await nothingWritten(w);
  });
});

describe("klyro check report --change", () => {
  it.each([["the triage", TRIAGE, CHANGE], ["the owner", OWNER, LINK]] as const)("writes both blocks and sets both statuses for %s", async (_who, env, change) => {
    const w = await world({ env });
    await saveScan(w.paths.stateDir, SCANNED);
    expect((await w.report("security", await w.file([FINDING]), change)).output).toContain("klyro/security is success on o/r#10 at aaaaaaa");
    expect(await w.report("review", await w.file(), change)).toEqual({ output: "klyro/review is success on o/r#10 at aaaaaaa: No findings\n", failed: false });
    expect(w.gh.statuses.map((s) => [s.sha, s.context, s.state])).toEqual([[HEAD, SECURITY, "success"], [HEAD, REVIEW, "success"]]);
    expect(w.pull.body).toMatch(/^Fixes F-1a2b3c\.[\s\S]*### Security: passed on aaaaaaa[\s\S]*### Code review: passed on aaaaaaa/);
    for (const folder of w.gitFolders) expect(folder).toBe(join(w.paths.stateDir, "checked", "o"));
  });

  it("passes a draft, and finds a record in another letter case", async () => {
    const w = await world({ pull: { isDraft: true }, recorded: ["o/r#10"] });
    expect((await w.report("review", await w.file(), "O/R#10")).failed).toBe(false);
    expect(w.gh.statuses.map((s) => s.context)).toEqual([REVIEW]);
  });

  it("posts a check run in place of each status with the owner's GitHub App", async () => {
    const w = await world();
    await saveScan(w.paths.stateDir, SCANNED);
    await mkdir(w.paths.configDir, { recursive: true });
    await writeFile(w.paths.configFile, JSON.stringify({ version: 1, github: { checksApp: { id: 31337 } } }));
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    await writeFile(join(w.paths.configDir, "github-app.pem"), pem, { mode: 0o600 });
    for (const kind of ["security", "review"]) expect((await w.report(kind, await w.file())).output).toContain(`klyro/${kind} check run is success on o/r#10`);
    const runs = w.gh.requests.filter((r) => r.method === "POST" && r.path === "/repos/o/r/check-runs");
    expect(runs.map((r) => [r.body?.name, r.body?.head_sha, r.body?.conclusion])).toEqual([[SECURITY, HEAD, "success"], [REVIEW, HEAD, "success"]]);
    expect(w.gh.statuses).toEqual([]);
  });

  it.each([["a pass", SCANNED, "success"], ["an unsettled high scanner finding", UNSETTLED, "failure"]] as const)("gives a ticket's block, state and description for %s", async (_what, scan, state) => {
    const [ticket, change] = [await world(), await world()];
    for (const w of [ticket, change]) await saveScan(w.paths.stateDir, scan);
    const list = [{ ...FINDING, disposition: { kind: "declined", reason: "Out of scope: the brief leaves it out." } }];
    await ticket.klyro({ KLYRO_REF: "o/r#2" }, "report", "--kind", "security", "--file", await ticket.file(list), "--dir", await worktree(ticket));
    await change.report("security", await change.file(list));
    expect(change.gh.statuses.map((s) => s.state)).toEqual([state]);
    expect(change.gh.statuses).toEqual(ticket.gh.statuses);
    expect(change.pull.body).toBe(ticket.pull.body);
  });

  it("reads no issue and no brief for a review", async () => {
    const w = await world();
    await w.report("review", await w.file());
    expect(w.gh.requests.filter((r) => r.path.includes("/issues") || (r.path === "/graphql" && r.operation !== "" && /issue|brief|ticket/i.test(r.operation ?? "")))).toEqual([]);
  });

  it("keeps the gate closed for a commit after the reviewed head that no helper read, and names it", async () => {
    const w = await world({ git: (command) => (command.startsWith("log ") ? { stdout: `\u0001${HEAD}\n\nM\tsrc/a.ts\n` } : undefined) });
    const done = await w.report("review", await w.file([], OLD));
    expect(done.failed).toBe(true);
    expect(done.output).toContain("open: commit aaaaaaa changes src/a.ts after the reviewed head bbbbbbb; review that change again");
    expect(w.gh.statuses.map((s) => [s.context, s.state])).toEqual([[REVIEW, "failure"]]);
  });

  it("fails security without a scan, and names the scan with --change", async () => {
    const w = await world();
    expect((await w.report("security", await w.file())).output).toContain("open: no scan of this head; run `klyro check scan --change o/r#10` first");
    expect(w.gh.statuses.map((s) => s.state)).toEqual(["failure"]);
  });

  it("fails security for a scan that starts after the merge base, and says nothing of --base", async () => {
    const w = await world({ git: (command) => (command === `merge-base --is-ancestor ${LATER} ${MB}` ? { code: 1 } : undefined) });
    await saveScan(w.paths.stateDir, { ...SCANNED, mergeBase: LATER });
    const { output, failed } = await w.report("security", await w.file());
    expect(failed).toBe(true);
    expect(output).toContain("open: the scan started at eeeeeee, after the PR's merge-base ccccccc with origin/main; run `klyro check scan --change o/r#10` again");
    expect(output).not.toContain("--base");
  });

  it("refuses a stored scan that does not parse, and names the scan with --change", async () => {
    const w = await world();
    const stored = scanFile(w.paths.stateDir, "o/r", HEAD);
    await mkdir(dirname(stored), { recursive: true });
    for (const text of ["{}", "{"]) {
      await writeFile(stored, text);
      expect(await failure(w.report("security", await w.file()))).toContain("does not parse; run `klyro check scan --change o/r#10` again");
    }
    expect(w.gh.statuses).toEqual([]);
    expect(w.pull.body).toBe(w.body);
  });

  it("refuses a finding deferred to a Linear issue before any request, and takes a GitHub issue's number", async () => {
    const w = await world();
    const refused = await w.report("review", await w.file([deferredTo("ABC-12")]));
    expect(refused.failed).toBe(true);
    expect(refused.output).toContain("holds findings that do not fit o/r#10; nothing was reported:");
    expect(refused.output).toContain("R1: ABC-12 is a Linear issue's id, but the pull request's fixes go to a GitHub repo; give the number of the follow-up's GitHub issue");
    expect(w.gh.requests).toEqual([]);
    expect((await w.report("review", await w.file([deferredTo(12)]))).failed).toBe(false);
    expect(w.pull.body).toContain("Deferred to #12:");
  });

  it("refuses a finding deferred to the pull request itself, before any request", async () => {
    const w = await world();
    const refused = await w.report("review", await w.file([deferredTo(10)]));
    expect(refused.failed).toBe(true);
    expect(refused.output).toContain("R1: #10 is the pull request itself; name the follow-up it is deferred to");
    expect(w.gh.requests).toEqual([]);
    expect(w.pull.body).toBe(w.body);
  });

  it("refuses a title or a reason that would close an issue when the pull request merges, before any request", async () => {
    const w = await world();
    const declined = (reason: string) => ({ ...FINDING, disposition: { kind: "declined", reason } });
    const closing: [finding: unknown, issue: string][] = [
      [deferredTo(12, {}, "Out of scope here. Fixes #12 later."), "o/r#12"],
      [deferredTo(12, {}, "Resolved: https://github.com/o/r/issues/12"), "o/r#12"],
      [deferredTo(12, { title: "We fix #12 in its own PR" }), "o/r#12"],
      // Not only the finding's own follow-up: the other report, or another finding, may have deferred to it.
      [declined("The follow-up fixes #12 and covers this too."), "o/r#12"],
      [declined("This closes x/y#7 as well, see there."), "x/y#7"],
    ];
    for (const [finding, issue] of closing) {
      const refused = await w.report("review", await w.file([finding]));
      expect(refused.failed).toBe(true);
      expect(refused.output).toContain(`R1: its title or reason would close ${issue} when the PR merges; reword it`);
    }
    expect(w.gh.requests).toEqual([]);
    expect(w.pull.body).toBe(w.body);
    for (const reason of ["Out of scope here, see #12.", "The fix for this is in #12."]) {
      expect((await w.report("review", await w.file([deferredTo(12, {}, reason)]))).failed, reason).toBe(false);
    }
  });

  it("refuses a --file no session may read", async () => {
    const w = await world();
    const secret = join(w.paths.stateDir, "passkey.json");
    await writeFile(secret, "{}");
    expect(await failure(w.report("review", secret))).toMatch(/is a protected Klyro or credential path/);
    expect(w.gh.requests).toEqual([]);
  });

  it.each<[string, (pull: FakePull) => void, string]>([
    ["its head moved", (pull) => void (pull.headRefOid = LATER), "o/r#10 got a new push meanwhile (eeeeeee)"],
    ["its base branch changed", (pull) => void (pull.baseRefName = `re${ESC}lease`), "o/r#10 was retargeted to re\\u001blease meanwhile"],
    ["it was closed", (pull) => void (pull.state = "CLOSED"), "o/r#10 was closed meanwhile"],
    ["it was merged", (pull) => void (pull.state = "MERGED"), "o/r#10 was merged meanwhile"],
  ])("writes nothing when %s after the first read", async (_what, change, text) => {
    for (const kind of ["security", "review"]) {
      const w = await world();
      w.between.change = () => change(w.pull);
      expect(await failure(w.report(kind, await w.file()))).toContain(text);
      expect(w.reads.count).toBe(2);
      await nothingWritten(w);
    }
  });
});

describe("what --change refuses", () => {
  it.each<[string, Env]>([
    ["a manager", { KLYRO_ROLE: "manager", KLYRO_SESSION: "klyro-manager-x" }],
    ["a worker", { KLYRO_ROLE: "worker", KLYRO_SESSION: "klyro-worker-x", KLYRO_REF: "o/r#2" }],
    ["a session with no role", { KLYRO_SESSION: "klyro-x" }],
  ])("refuses %s before it reads the change, the config or the file", async (_who, env) => {
    const w = await world({ env });
    await mkdir(dirname(w.paths.configFile), { recursive: true });
    await writeFile(w.paths.configFile, "{ broken");
    expect(await failure(w.scan("not a change"))).toBe(CHECK_CHANGE_TRIAGE_ONLY);
    expect(await failure(w.report("not a kind", join(w.outside, "missing.json"), "not a change"))).toBe(CHECK_CHANGE_TRIAGE_ONLY);
    expect(w.gh.requests).toEqual([]);
    await nothingWritten(w);
  });

  it("refuses the options it replaces, and a proof or a scenario, without a request", async () => {
    const w = await world();
    const path = await w.file();
    for (const [option, value] of [["--dir", w.outside], ["--base", "origin/main"]] as const) expect(await failure(w.scan(CHANGE, option, value))).toContain(`--change takes no ${option}:`);
    for (const [option, value] of [["--dir", w.outside], ["--ticket", "o/r#2"]] as const) expect(await failure(w.report("review", path, CHANGE, option, value))).toContain(`--change takes no ${option}:`);
    for (const kind of ["proof", "scenario"]) expect(await failure(w.report(kind, path))).toContain(`--change takes no --kind ${kind}:`);
    expect(w.gh.requests).toEqual([]);
    await nothingWritten(w);
  });

  it("refuses a malformed change with the parser's own text", async () => {
    for (const text of ["o/r", `${LINK}/files`]) {
      const w = await world();
      const expected = new ChangeRefError(text).message;
      expect(await failure(w.scan(text))).toBe(expected);
      expect(await failure(w.report("review", await w.file(), text))).toBe(expected);
      expect(w.gh.requests).toEqual([]);
    }
  });

  it("refuses a pull request that is not on record without a request, whatever its label", async () => {
    for (const recorded of [null, ["o/r#11"]]) {
      await allRefused(() => world({ recorded, pull: { labels: ["klyro:triage"] } }), (message, w) => {
        expect(message).toBe("o/r#10 is not on record as the triage's; run `klyro triage follow o/r#10` first");
        expect(w.gh.requests).toEqual([]);
      });
    }
  });

  it("refuses a record that cannot be read, with its path", async () => {
    const damaged = async () => {
      const w = await world();
      await writeFile(w.record, "{");
      return w;
    };
    const folder = async () => {
      const w = await world({ recorded: null });
      await mkdir(w.record, { recursive: true });
      return w;
    };
    for (const make of [damaged, folder]) {
      await allRefused(make, (message, w) => {
        expect(message).toContain(w.record);
        expect(w.gh.requests).toEqual([]);
      });
    }
  });

  it.each(["CLOSED", "MERGED"] as const)("refuses a %s pull request", async (state) => {
    await allRefused(() => world({ pull: { state } }), (message) => expect(message).toBe(`o/r#10 is not open: it is ${state.toLowerCase()}`));
  });

  it("refuses one that goes into another branch than the default one, both names escaped", async () => {
    await allRefused(() => world({ pull: { baseRefName: `re${ESC}lease`, defaultBranch: `ma${ESC}in` } }), (message) => {
      expect(message).toBe("o/r#10 goes into re\\u001blease, not into the default branch ma\\u001bin");
    });
  });

  it("fails when the first read fails, and writes nothing", async () => {
    const failing = async () => {
      const w = await world();
      w.reads.fail = true;
      return w;
    };
    await allRefused(failing, (message) => {
      expect(message).toMatch(/^could not read o\/r#10: .*zz-no/);
      expect(message).not.toContain(ESC);
    });
  });
});
