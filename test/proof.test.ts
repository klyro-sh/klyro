import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { After } from "../src/clock.js";
import { buildProgram } from "../src/cli.js";
import { runProcess } from "../src/exec.js";
import { unwrap } from "../src/markdown-lines.js";
import {
  type ChangedFile,
  changedTestsRun,
  classify,
  COULD_NOT_PROVE,
  JOURNAL_NAME,
  KILL_GRACE_MS,
  type OnSignals,
  outcomeOfRuns,
  parseProofResult,
  parseProofSettings,
  parseRawDiff,
  type ProofPlan,
  proofPlan,
  proofRefusal,
  type ProofResult,
  prove,
  PROVED_IN_CI,
  type ProveDeps,
  renderProofBlock,
  runGroup,
  settleProof,
  skipReason,
} from "../src/quality/proof.js";
import { type ProveQueue, TURN_ENV, TURN_HELD } from "../src/quality/prove-queue.js";
import { isTestPath } from "../src/quality/report.js";
import { EXCLUDED_COMMANDS, WORKER_DENY } from "../src/sessions/sandbox.js";
import { FakeClock, tempPaths } from "./helpers.js";
import { proofExcludeArgs, readLocalPortSuites } from "./local-port-suites.js";

/** Why a PR of test files only is skipped when the settings' globs leave some of them out. */
const LEFT_OUT = "the PR changes only test files, and the settings leave some of them out, so there is nothing to prove";

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

/**
 * Each `git commit` starts `git maintenance run --auto --detach`, which can outlive the commit: it takes
 * .git/objects/maintenance.lock and may pack refs in the background. Left on, it can write in .git/objects while
 * afterAll removes the repo, and rm fails with ENOTEMPTY though every test passed. The suite needs no maintenance.
 */
async function git(dir: string, ...args: string[]): Promise<string> {
  const config = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "maintenance.auto=false"];
  const result = await runProcess("git", ["-C", dir, ...config, ...args], { env: gitEnv });
  expect(result.code, result.stderr).toBe(0);
  return result.stdout;
}

/** A check that passes only when src/a.txt holds "new"; it records what it saw in $SEEN. */
const CHECK = `import { readFileSync, writeFileSync, existsSync } from "node:fs";
const a = existsSync("src/a.txt") ? readFileSync("src/a.txt", "utf8").trim() : "(none)";
if (process.env.SEEN) writeFileSync(process.env.SEEN, JSON.stringify({ a, test: existsSync("test/a.test.txt") ? readFileSync("test/a.test.txt", "utf8") : null }) + "\\n", { flag: "a" });
process.exit(a === "new" ? 0 : 1);
`;
const PROOF = JSON.stringify({ version: 1, command: ["node", "check.mjs"] });

type Files = Record<string, string | null>;

/** One repo for the suite; each case gets its own base branch (as origin/base-N) and a PR branch on it. */
let repo = "";
let scratch = "";
let n = 0;
let root = "";

afterAll(async () => {
  if (root !== "") await rm(root, { recursive: true, force: true });
});

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "klyro-proof-")));
  repo = join(root, "repo");
  scratch = join(root, "scratch");
  await mkdir(repo);
  await mkdir(scratch);
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "commit", "-q", "--allow-empty", "-m", "root");
});

async function put(files: Files): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const full = join(repo, path);
    if (content === null) await rm(full, { recursive: true, force: true });
    else {
      await rm(full, { recursive: true, force: true });
      await mkdir(join(full, ".."), { recursive: true });
      await writeFile(full, content);
    }
  }
}

/** Makes origin/base-N with `base` and checks out a PR branch that applies `pr` on top. Returns the base ref. */
async function pr(base: Files, change: Files, extra?: () => Promise<void>): Promise<string> {
  n += 1;
  await git(repo, "checkout", "-q", "-f", "--orphan", `base-${n}`);
  await git(repo, "rm", "-rqf", "--cached", "--ignore-unmatch", ".");
  await git(repo, "clean", "-qffdx");
  await put(base);
  await git(repo, "add", "-A", "-f");
  await git(repo, "commit", "-qm", "base");
  await git(repo, "update-ref", `refs/remotes/origin/base-${n}`, "HEAD");
  await git(repo, "checkout", "-q", "-b", `pr-${n}`);
  await put(change);
  await extra?.();
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "pr", "--allow-empty");
  return `origin/base-${n}`;
}

const baseFiles = (proof: string | null = PROOF): Files => ({ ".klyro/proof.json": proof, "check.mjs": CHECK, "src/a.txt": "old\n", "README.md": "hi\n" });
const proving: Files = { "src/a.txt": "new\n", "test/a.test.txt": "a test\n" };

interface Harness {
  readonly lines: string[];
  readonly afters: { ms: number; fn: () => void }[];
  readonly kills: [number, NodeJS.Signals | 0 | undefined][];
  deps: ProveDeps;
}

/** Deps with a fake timer that fires nothing unless asked, and a recording kill. */
function harness(over: Partial<ProveDeps> & { fireTimeouts?: number[] } = {}): Harness {
  const lines: string[] = [];
  const afters: Harness["afters"] = [];
  const kills: Harness["kills"] = [];
  let timeouts = 0;
  const after: After = (ms, fn) => {
    afters.push({ ms, fn });
    let cancelled = false;
    if (ms !== KILL_GRACE_MS) {
      timeouts += 1;
      if (over.fireTimeouts?.includes(timeouts)) setImmediate(() => !cancelled && fn());
    }
    return () => {
      cancelled = true;
    };
  };
  const kill = (pid: number, signal?: NodeJS.Signals | 0) => {
    kills.push([pid, signal]);
    process.kill(pid, signal);
  };
  const deps: ProveDeps = { run: runProcess, env: gitEnv, after, kill, clock: new FakeClock(), signals: () => () => undefined, out: (line) => lines.push(line), ...over };
  return { lines, afters, kills, deps };
}

const out = () => join(scratch, `r-${n}.json`);
const status = () => git(repo, "status", "--porcelain", "--untracked-files=normal");
const readResult = async () => JSON.parse(await readFile(out(), "utf8")) as Record<string, unknown>;
const journalPath = async () => join((await git(repo, "rev-parse", "--absolute-git-dir")).trim(), JOURNAL_NAME);
const present = (path: string) => stat(path).then(() => true, () => false);

describe("klyro prove", () => {
  it("proves a PR whose test fails on the base's source, and leaves the worktree clean", async () => {
    const base = await pr(baseFiles(), proving);
    const seen = join(scratch, `seen-${n}`);
    const h = harness({ env: { ...gitEnv, SEEN: seen } });
    const end = await prove({ dir: repo, base, out: out() }, h.deps);
    expect(end.code).toBe(0);
    expect(h.lines.at(-1)).toBe("Proved: `node check.mjs` passes at the head and fails without the change (1 file reverted)");
    const result = await readResult();
    expect(result.reason).toBe("`node check.mjs` passes at the head and fails without the change (1 file reverted)");
    expect(result).toMatchObject({ outcome: "proved", tests: ["test/a.test.txt"], reverted: ["src/a.txt"], command: ["node", "check.mjs"], base });
    expect(result.runs).toMatchObject({ head: { code: 0, timedOut: false }, reverted: { code: 1, timedOut: false } });
    expect(await status()).toBe("");
    // The reverted run saw the base's source with the head's test.
    expect((await readFile(seen, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as unknown)).toEqual([
      { a: "new", test: "a test\n" },
      { a: "old", test: "a test\n" },
    ]);
    expect(await present(await journalPath())).toBe(false);
  });

  it("is not proved when the test passes on the base's source", async () => {
    const base = await pr({ ...baseFiles(), "check.mjs": "process.exit(0);\n" }, proving);
    const h = harness();
    const end = await prove({ dir: repo, base, out: out() }, h.deps);
    expect(end.code).toBe(1);
    expect(h.lines).toContain("Not proved: `node check.mjs` passes without the change: no test fails when the PR's non-test files are reverted");
    expect((await readResult()).outcome).toBe("not-proved");
    expect(await status()).toBe("");
  });

  it("stops at a head that fails or times out, and counts a reverted run that times out as proof", async () => {
    let base = await pr(baseFiles(), { "test/a.test.txt": "a test\n", "README.md": "x\n" });
    let h = harness();
    let end = await prove({ dir: repo, base, out: out() }, h.deps);
    expect(end.code).toBe(1);
    expect(h.lines).toContain("Head failed: `node check.mjs` fails at the head");
    expect((await readResult()).runs).not.toHaveProperty("reverted");

    const hang = `import { readFileSync } from "node:fs";\nif (readFileSync("src/a.txt", "utf8").trim() === "old") setInterval(() => {}, 1000); else process.exit(0);\n`;
    base = await pr({ ...baseFiles(), "check.mjs": hang }, { "src/a.txt": "old\n", "test/a.test.txt": "t\n", "README.md": "y\n" });
    h = harness({ fireTimeouts: [1] });
    end = await prove({ dir: repo, base, out: out() }, h.deps);
    expect(h.lines).toContain("Head failed: `node check.mjs` timed out at the head after 10 min");
    expect(h.afters.filter((a) => a.ms === 600_000)).toHaveLength(1);

    base = await pr({ ...baseFiles(), "check.mjs": hang }, proving);
    h = harness({ fireTimeouts: [2] });
    end = await prove({ dir: repo, base, out: out() }, h.deps);
    expect(end.code).toBe(0);
    expect(h.lines.at(-1)).toBe("Proved: `node check.mjs` passes at the head and fails without the change (1 file reverted) (timed out without the change)");
    expect(await status()).toBe("");
  });

  it("stops at a head run that changes a tracked file", async () => {
    const dirty = `import { writeFileSync } from "node:fs";\nwriteFileSync("README.md", "touched\\n");\n`;
    const base = await pr(baseFiles(), { ...proving, "check.mjs": dirty }, undefined);
    // The command is read from the base, which runs the PR's check.mjs at the head.
    const h = harness();
    const end = await prove({ dir: repo, base, out: out() }, h.deps);
    expect(end.code).toBe(1);
    expect(h.lines.join("\n")).toContain("changes tracked files (README.md)");
    expect(h.afters.filter((a) => a.ms === 600_000)).toHaveLength(1);
    await git(repo, "checkout", "-q", "--", "README.md");
  });

  it("skips, with its reason and without running the command", async () => {
    const cases: [Files, Files, string][] = [
      [baseFiles(null), proving, "no .klyro/proof.json at the merge base, so the test command is unknown"],
      [{ ...baseFiles(), "package-lock.json": "{}\n" }, { "README.md": "new\n", "package-lock.json": "{ }\n" }, "the PR adds or changes no test file"],
      [{ ...baseFiles(), "test/old.test.txt": "x\n" }, { "test/old.test.txt": null }, "the PR adds or changes no test file"],
      [baseFiles(), { "test/a.test.txt": "a\n" }, "the PR changes only test files, so there is nothing to revert"],
      [baseFiles(), { "test/a.test.txt": "a\n", "changes/x.md": "---\ntype: fix\n---\nx\n" }, "the PR changes only test files, so there is nothing to revert"],
    ];
    for (const [baseSet, change, reason] of cases) {
      const base = await pr(baseSet, change);
      const h = harness({ spawn: (() => expect.unreachable("the command must not run")) as never });
      const end = await prove({ dir: repo, base, out: out() }, h.deps);
      expect(end.code).toBe(0);
      expect(h.lines).toEqual([`Skipped: ${reason}.`]);
      expect(await readResult()).toMatchObject({ outcome: "skipped", reason });
    }
  });

  it("skips a PR that changes only tests when the globs leave one out, and the report takes only that result", async () => {
    const settings = JSON.stringify({ version: 1, command: ["node", "check.mjs"], tests: ["test/!(port.test.ts)"] });
    const base = await pr({ ...baseFiles(settings), "test/port.test.ts": "old\n" }, { "test/port.test.ts": "new\n", "test/other.test.ts": "a\n" });
    const h = harness({ spawn: (() => expect.unreachable("the command must not run")) as never });
    expect((await prove({ dir: repo, base, out: out() }, h.deps)).code).toBe(0);
    expect(h.lines).toEqual([`Skipped: ${LEFT_OUT}.`]);
    expect(await readResult()).toMatchObject({ outcome: "skipped", reason: LEFT_OUT });

    const parsed = parseProofResult(await readFile(out(), "utf8"));
    if (!("result" in parsed)) throw new Error(parsed.problems.join("; "));
    const plan = await proofPlan((args) => runProcess("git", ["-C", repo, ...args], { env: gitEnv }), (await git(repo, "merge-base", base, "HEAD")).trim(), "HEAD");
    expect(plan).toMatchObject({ kind: "skipped", reason: LEFT_OUT });
    expect(proofRefusal(parsed.result, plan)).toBeUndefined();
    const run = { code: 0, timedOut: false, seconds: 1 };
    const notProved: ProofResult = { ...parsed.result, outcome: "not-proved", tests: ["test/other.test.ts"], reverted: ["test/port.test.ts"], runs: { head: run, reverted: run } };
    expect(proofRefusal(notProved, plan)).toEqual(expect.any(String));
  });

  it("fails, rather than skipping, when git cannot read the merge base for the settings", async () => {
    const base = await pr(baseFiles(), proving);
    const run: typeof runProcess = async (program, args, options) =>
      args.includes("ls-tree") && args.includes(".klyro/proof.json") ? { code: 128, stdout: "", stderr: "fatal: bad object" } : runProcess(program, args, options);
    const h = harness({ run, spawn: (() => expect.unreachable("the command must not run")) as never });
    await expect(prove({ dir: repo, base, out: out() }, h.deps)).rejects.toThrow("git ls-tree failed at the merge base: fatal: bad object");
    expect(await present(out())).toBe(false);
  });

  it("fails, rather than going on, when git status fails after the head run", async () => {
    const base = await pr(baseFiles(), proving);
    let statuses = 0;
    const run: typeof runProcess = async (program, args, options) =>
      args.includes("status") && ++statuses === 2 ? { code: 128, stdout: "", stderr: "fatal: index broken" } : runProcess(program, args, options);
    const h = harness({ run });
    await expect(prove({ dir: repo, base, out: out() }, h.deps)).rejects.toThrow("git status failed after the head run, so nothing was reverted: fatal: index broken");
    expect(h.afters.filter((a) => a.ms === 600_000)).toHaveLength(1);
    expect(await present(await journalPath())).toBe(false);
    expect(await status()).toBe("");
  });

  it("reads .klyro/proof.json at the merge base only, and refuses an invalid one", async () => {
    const base = await pr(baseFiles(), { ...proving, ".klyro/proof.json": JSON.stringify({ version: 1, command: ["true"] }) });
    const h = harness();
    expect((await prove({ dir: repo, base, out: out() }, h.deps)).code).toBe(0);
    expect((await readResult()).command).toEqual(["node", "check.mjs"]);

    const invalid: [string, string][] = [
      [JSON.stringify({ version: 1 }), "command"],
      [JSON.stringify({ version: 1, command: ["x"], timeoutMinutes: 0 }), "timeoutMinutes"],
      [JSON.stringify({ version: 1, command: ["x"], timeoutMinutes: 61 }), "timeoutMinutes"],
      [JSON.stringify({ version: 1, command: ["x"], extra: 1 }), "extra"],
      ["{ broken", "not valid JSON"],
    ];
    for (const [text, problem] of invalid) {
      const b = await pr(baseFiles(text), proving);
      const hi = harness();
      expect((await prove({ dir: repo, base: b, out: out() }, hi.deps)).code).toBe(1);
      const result = await readResult();
      expect(result.outcome).toBe("invalid");
      expect(String(result.reason)).toContain(problem);
    }
    expect(parseProofSettings(JSON.stringify({ version: 1, command: ["./zuke", "test"], tests: ["test/**"], timeoutMinutes: 60 }))).toHaveProperty("settings");
  });

  it("takes notTests beside tests, and names it in the problem of a wrong one", () => {
    const parse = (over: object) => parseProofSettings(JSON.stringify({ version: 1, command: ["x"], tests: ["test/**"], ...over }));
    const many = (count: number) => Array.from({ length: count }, (_, i) => `test/${i}.test.ts`);
    expect(parse({ notTests: ["test/a.test.ts"] })).toEqual({ settings: { version: 1, command: ["x"], tests: ["test/**"], notTests: ["test/a.test.ts"] } });
    expect(parse({ notTests: many(200) })).toHaveProperty("settings");
    for (const wrong of [{ notTests: [] }, { notTests: [""] }, { notTests: many(201) }, { tests: undefined, notTests: ["test/a.test.ts"] }]) {
      expect(parse(wrong), JSON.stringify(wrong).slice(0, 80)).toEqual({ problem: expect.stringContaining("notTests") });
    }
  });

  it("takes the files of notTests out of the tests", () => {
    const files = ["src/a.ts", "test/a.test.ts", "test/b.test.ts", "test/port/x.test.ts"].map((path) => ({ path, status: "M" as const }));
    const c = classify(files, ["test/**"], ["test/a.test.ts", "test/port/**"]);
    expect(c.tests.map((f) => f.path)).toEqual(["test/b.test.ts"]);
    expect(c.reverted.map((f) => f.path)).toEqual(["src/a.ts", "test/a.test.ts", "test/port/x.test.ts"]);
  });

  it("puts a changed suite of notTests back for the reverted run, and skips a PR that changes only such suites", async () => {
    const settings = JSON.stringify({ version: 1, command: ["node", "check.mjs"], tests: ["test/**"], notTests: ["test/port.test.txt"] });
    const record = `import { readFileSync, writeFileSync } from "node:fs";
const r = (p) => readFileSync(p, "utf8").trim();
writeFileSync(process.env.SEEN, JSON.stringify({ a: r("src/a.txt"), test: r("test/a.test.txt"), port: r("test/port.test.txt") }) + "\\n", { flag: "a" });
process.exit(r("src/a.txt") === "new" ? 0 : 1);
`;
    const files: Files = { ...baseFiles(settings), "check.mjs": record, "test/a.test.txt": "old\n", "test/port.test.txt": "old\n" };
    const base = await pr(files, { "src/a.txt": "new\n", "test/a.test.txt": "new\n", "test/port.test.txt": "new\n" });
    const seen = join(scratch, `seen-${n}`);
    expect((await prove({ dir: repo, base, out: out() }, harness({ env: { ...gitEnv, SEEN: seen } }).deps)).code).toBe(0);
    expect(await readResult()).toMatchObject({ outcome: "proved", tests: ["test/a.test.txt"], reverted: ["src/a.txt", "test/port.test.txt"] });
    expect((await readFile(seen, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as unknown)).toEqual([
      { a: "new", test: "new", port: "new" },
      { a: "old", test: "new", port: "old" },
    ]);
    expect(await status()).toBe("");

    const only = await pr(files, { "test/port.test.txt": "new\n" });
    const h = harness({ spawn: (() => expect.unreachable("the command must not run")) as never });
    expect((await prove({ dir: repo, base: only, out: out() }, h.deps)).code).toBe(0);
    expect(h.lines).toEqual([`Skipped: ${LEFT_OUT}.`]);
    expect(await readResult()).toMatchObject({ outcome: "skipped", reason: LEFT_OUT });
  });

  it("ignores the notTests that a PR itself adds or changes", async () => {
    const settings = (notTests?: string[]) => JSON.stringify({ version: 1, command: ["node", "check.mjs"], tests: ["test/**"], notTests });
    for (const before of [undefined, ["test/other.test.txt"]]) {
      const base = await pr(baseFiles(settings(before)), { ...proving, ".klyro/proof.json": settings(["test/a.test.txt"]) });
      expect((await prove({ dir: repo, base, out: out() }, harness().deps)).code).toBe(0);
      expect(await readResult()).toMatchObject({ outcome: "proved", tests: ["test/a.test.txt"], reverted: [".klyro/proof.json", "src/a.txt"] });
    }
  });

  it("classifies by the tests globs, else isTestPath; a rename is a delete and an add; a submodule is in neither", () => {
    const raw = [
      ":100644 100644 a b M", "src/a.ts",
      ":000000 100644 0 b A", "spec/a.check",
      ":100644 000000 a 0 D", "src/old.ts",
      ":000000 100644 0 b A", "src/new.ts",
      ":160000 160000 a b M", "vendor/lib",
      ":000000 100644 0 b A", "test/x.test.ts",
      "",
    ].join("\0");
    const files = parseRawDiff(raw);
    expect(files.map((f) => f.path)).toEqual(["src/a.ts", "spec/a.check", "src/old.ts", "src/new.ts", "test/x.test.ts"]);
    expect(classify(files, undefined)).toMatchObject({ tests: [{ path: "test/x.test.ts" }] });
    const globbed = classify(files, ["spec/**"]);
    expect(globbed.tests.map((f) => f.path)).toEqual(["spec/a.check"]);
    expect(globbed.reverted.map((f) => f.path)).toEqual(["src/a.ts", "src/old.ts", "src/new.ts", "test/x.test.ts"]);
  });

  it("reverts modified, deleted and added files, keeps tests at the head, and leaves the index and untracked output alone", async () => {
    const record = `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const r = (p) => existsSync(p) ? readFileSync(p, "utf8").trim() : null;
writeFileSync(process.env.SEEN, JSON.stringify({ a: r("src/a.txt"), gone: r("src/gone.txt"), added: r("src/added.txt"), test: r("test/a.test.txt") }) + "\\n", { flag: "a" });
writeFileSync("made.out.txt", "x");
process.exit(r("src/a.txt") === "new" ? 0 : 1);
`;
    const base = await pr({ ...baseFiles(), "check.mjs": record, "src/gone.txt": "was\n" }, { ...proving, "src/gone.txt": null, "src/added.txt": "added\n" });
    const index = await git(repo, "ls-files", "-s");
    const seen = join(scratch, `seen-${n}`);
    const h = harness({ env: { ...gitEnv, SEEN: seen } });
    expect((await prove({ dir: repo, base, out: out() }, h.deps)).code).toBe(0);
    const [atHead, reverted] = (await readFile(seen, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as unknown);
    expect(atHead).toEqual({ a: "new", gone: null, added: "added", test: "a test" });
    expect(reverted).toEqual({ a: "old", gone: "was", added: null, test: "a test" });
    expect(await git(repo, "status", "--porcelain", "--untracked-files=no")).toBe("");
    expect(await git(repo, "ls-files", "-s")).toBe(index);
    expect(h.lines.join("\n")).toContain("made.out.txt");
    expect(await present(join(repo, "made.out.txt"))).toBe(true);
    await unlink(join(repo, "made.out.txt"));
  });

  it("reverts a file turned into a folder, and restores the folder", async () => {
    const check = `import { statSync } from "node:fs";\nprocess.exit(statSync("src/x").isDirectory() ? 0 : 1);\n`;
    const base = await pr({ ...baseFiles(), "check.mjs": check, "src/x": "file\n", "src/keep.txt": "k\n" }, { "src/x": null, "src/x/inner.txt": "in\n", "test/x.test.txt": "t\n" });
    const h = harness();
    const end = await prove({ dir: repo, base, out: out() }, h.deps);
    expect(h.lines.at(-1)).toContain("Proved:");
    expect(end.code).toBe(0);
    expect(await readFile(join(repo, "src/x/inner.txt"), "utf8")).toBe("in\n");
    expect(await status()).toBe("");
  });

  it("refuses an ignored file at a path the PR deleted, changing nothing", async () => {
    const base = await pr({ ...baseFiles(), ".gitignore": "*.gen\n", "src/b.gen": "tracked\n" }, { ...proving, "src/b.gen": null });
    await writeFile(join(repo, "src/b.gen"), "ignored now\n");
    const h = harness();
    await expect(prove({ dir: repo, base, out: out() }, h.deps)).rejects.toThrow("src/b.gen is on disk but not tracked at HEAD");
    expect(await readFile(join(repo, "src/a.txt"), "utf8")).toBe("new\n");
    expect(await present(await journalPath())).toBe(false);
    await unlink(join(repo, "src/b.gen"));
  });

  it("refuses an ignored file the head run makes at a path the revert writes, and keeps it", async () => {
    const regen = `import { readFileSync, writeFileSync } from "node:fs";\nwriteFileSync("src/gen.gen", "made\\n");\nprocess.exit(readFileSync("src/a.txt", "utf8").trim() === "new" ? 0 : 1);\n`;
    const base = await pr({ ...baseFiles(), ".gitignore": "*.gen\n", "check.mjs": regen, "src/gen.gen": "tracked\n" }, { ...proving, "src/gen.gen": null });
    const h = harness();
    await expect(prove({ dir: repo, base, out: out() }, h.deps)).rejects.toThrow("src/gen.gen is on disk but not tracked at HEAD, and the revert would overwrite or delete it, left by the head run");
    expect(h.afters.filter((a) => a.ms === 600_000)).toHaveLength(1);
    expect(await readFile(join(repo, "src/gen.gen"), "utf8")).toBe("made\n");
    expect(await readFile(join(repo, "src/a.txt"), "utf8")).toBe("new\n");
    expect(await present(await journalPath())).toBe(false);
    await unlink(join(repo, "src/gen.gen"));
  });

  it("treats a real rename as a delete and an add", async () => {
    const base = await pr({ ...baseFiles(), "src/old.txt": "same content that git would call a rename\n" }, proving, async () => {
      await git(repo, "mv", "src/old.txt", "src/renamed.txt");
    });
    const h = harness();
    expect((await prove({ dir: repo, base, out: out() }, h.deps)).code).toBe(0);
    expect(((await readResult()).reverted as string[]).sort()).toEqual(["src/a.txt", "src/old.txt", "src/renamed.txt"]);
    expect(await status()).toBe("");
  });

  it("refuses an untracked file in a folder the revert must turn into a file, and keeps the journal when the restore fails", async () => {
    let base = await pr({ ...baseFiles(), ".gitignore": "*.gen\n", "src/x": "file\n" }, { ...proving, "src/x": null, "src/x/in.txt": "in\n" });
    await writeFile(join(repo, "src/x/stray.gen"), "x");
    await expect(prove({ dir: repo, base, out: out() }, harness().deps)).rejects.toThrow("src/x/stray.gen is not tracked at HEAD and is inside src/x");
    expect(await readFile(join(repo, "src/a.txt"), "utf8")).toBe("new\n");
    await unlink(join(repo, "src/x/stray.gen"));

    // A folder at the base, a file at the head: the reverted run leaves a file in the folder, so the file cannot come back.
    const litter = `import { statSync, writeFileSync } from "node:fs";\nif (statSync("d").isDirectory()) { writeFileSync("d/junk.gen", "j"); process.exit(1); }\n`;
    base = await pr({ ...baseFiles(), ".gitignore": "*.gen\n", "check.mjs": litter, "d/a.txt": "a\n" }, { "d/a.txt": null, d: "file\n", "test/d.test.txt": "t\n" });
    // As if this run had ended: its pid is gone when --restore reads the journal.
    const h = harness({ pid: 999_999 });
    const end = await prove({ dir: repo, base, out: out() }, h.deps);
    expect(end.code).toBe(1);
    expect(h.lines.join("\n")).toContain("d/junk.gen");
    expect(await present(await journalPath())).toBe(true);
    // The finished run's group is not kept: a recovery must not kill an id the system may give to another group.
    expect(JSON.parse(await readFile(await journalPath(), "utf8"))).toMatchObject({ pgid: null });
    await unlink(join(repo, "d/junk.gen"));
    const restore = harness();
    expect((await prove({ dir: repo, restore: true }, restore.deps)).code).toBe(0);
    expect(await readFile(join(repo, "d"), "utf8")).toBe("file\n");
    expect(await status()).toBe("");
  });

  it("refuses a dirty worktree and a bad base", async () => {
    const base = await pr(baseFiles(), proving);
    await writeFile(join(repo, "README.md"), "edited\n");
    await expect(prove({ dir: repo, base, out: out() }, harness().deps)).rejects.toThrow("README.md");
    await git(repo, "checkout", "-q", "--", "README.md");
    await writeFile(join(repo, "loose.txt"), "x");
    await expect(prove({ dir: repo, base, out: out() }, harness().deps)).rejects.toThrow("loose.txt");
    await unlink(join(repo, "loose.txt"));
    await expect(prove({ dir: repo, base: "main", out: out() }, harness().deps)).rejects.toThrow("--base must be origin/<branch>");
    const missing = await prove({ dir: repo, out: out() }, harness().deps).then(() => "", (error: unknown) => String(error));
    expect(missing).toContain("--base is required");
    expect(missing).toContain("`klyro change view <change>`");
    expect(missing).not.toMatch(/\bgh\b/);
    await expect(prove({ dir: repo, base: "origin/nope", out: out() }, harness().deps)).rejects.toThrow("origin/nope does not resolve");
    await expect(prove({ dir: repo, base, out: join(repo, "src", "r.json") }, harness().deps)).rejects.toThrow("inside the worktree");
    // A shallow clone hides the merge base: the refusal says how to get the history back.
    const shallow = join((await git(repo, "rev-parse", "--absolute-git-dir")).trim(), "shallow");
    await writeFile(shallow, `${(await git(repo, "rev-parse", "HEAD")).trim()}\n`);
    try {
      await expect(prove({ dir: repo, base, out: out() }, harness().deps)).rejects.toThrow(`${base} and HEAD have no merge base; the clone is shallow: run \`klyro worker fetch\``);
    } finally {
      await unlink(shallow);
    }
    expect(await status()).toBe("");
  });

  it("refuses a journal of a run going on, restores one of a dead run, and refuses a journal it cannot trust", async () => {
    const base = await pr(baseFiles(), proving);
    const head = (await git(repo, "rev-parse", "HEAD")).trim();
    const journal = await journalPath();
    await writeFile(journal, JSON.stringify({ version: 1, pid: process.pid, pgid: null, head, paths: ["src/a.txt"] }));
    await expect(prove({ dir: repo, base, out: out() }, harness().deps)).rejects.toThrow(`another klyro prove is running (pid ${process.pid})`);
    await expect(prove({ dir: repo, restore: true }, harness().deps)).rejects.toThrow("another klyro prove is running");

    // A dead pid and a recorded group: the group is killed, the files put back.
    const dead = 999_999;
    await writeFile(join(repo, "src/a.txt"), "old\n");
    await writeFile(journal, JSON.stringify({ version: 1, pid: dead, pgid: 424_242, head, paths: ["src/a.txt"] }));
    const kills: [number, unknown][] = [];
    const kill = (pid: number, signal?: NodeJS.Signals | 0) => {
      kills.push([pid, signal]);
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    };
    const h = harness({ kill });
    expect((await prove({ dir: repo, restore: true }, h.deps)).code).toBe(0);
    expect(kills).toEqual([[dead, 0], [-424_242, "SIGKILL"]]);
    expect(h.lines.join("\n")).toContain("Restored 1 file");
    expect(await readFile(join(repo, "src/a.txt"), "utf8")).toBe("new\n");
    expect(await present(journal)).toBe(false);

    const none = harness();
    expect((await prove({ dir: repo, restore: true }, none.deps)).code).toBe(0);
    expect(none.lines).toEqual(["Nothing to restore: no interrupted klyro prove."]);

    for (const bad of [
      JSON.stringify({ version: 1, pid: dead, pgid: null, head, paths: ["/etc/hosts"] }),
      JSON.stringify({ version: 1, pid: dead, pgid: null, head, paths: ["src/../../x"] }),
      JSON.stringify({ version: 1, pid: dead, pgid: 1, head, paths: [] }),
      "{ nope",
    ]) {
      await writeFile(journal, bad);
      await expect(prove({ dir: repo, restore: true }, harness().deps)).rejects.toThrow(journal);
    }
    await unlink(journal);
    expect(await status()).toBe("");
  });

  it("restores the worktree and exits 143 on SIGTERM during the reverted run", async () => {
    const hang = `import { readFileSync } from "node:fs";\nif (readFileSync("src/a.txt", "utf8").trim() === "old") setInterval(() => {}, 1000); else process.exit(0);\n`;
    const base = await pr({ ...baseFiles(), "check.mjs": hang }, proving);
    let handler: ((s: NodeJS.Signals) => void) | undefined;
    const signals: OnSignals = (h) => {
      handler = h;
      return () => undefined;
    };
    let timeouts = 0;
    const after: After = (ms) => {
      if (ms !== KILL_GRACE_MS && ++timeouts === 2) setImmediate(() => handler?.("SIGTERM"));
      return () => undefined;
    };
    const h = harness({ signals, after });
    const end = await prove({ dir: repo, base, out: out() }, h.deps);
    expect(end.code).toBe(143);
    expect(await readFile(join(repo, "src/a.txt"), "utf8")).toBe("new\n");
    expect(await status()).toBe("");
    expect(await present(await journalPath())).toBe(false);
  });

  it("prints a path holding a control character escaped", async () => {
    const base = await pr({ ...baseFiles(), ".gitignore": "*.gen\n", "src/\u001b[2Jx.gen": "t\n" }, { ...proving, "src/\u001b[2Jx.gen": null });
    await writeFile(join(repo, "src/\u001b[2Jx.gen"), "ignored\n");
    const error = await prove({ dir: repo, base, out: out() }, harness().deps).catch((e: unknown) => e as Error);
    expect(String(error)).toContain("src/\\u001b[2Jx.gen");
    expect(String(error)).not.toContain("\u001b");
    await unlink(join(repo, "src/\u001b[2Jx.gen"));
  });

  it("works through the CLI with an unreadable config folder and writes nothing in the state folder", async () => {
    const base = await pr(baseFiles(), proving);
    const paths = await tempPaths();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(join(paths.configDir, "config.json"), "{}");
    await chmod(paths.configDir, 0o000);
    let output = "";
    let failed = false;
    try {
      const program = buildProgram({
        env: gitEnv,
        paths,
        run: runProcess,
        out: (text) => {
          output += text;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
        clock: new FakeClock(),
        // Its own queue folder: the machine's may be held by the proof that runs these tests.
        proveQueue: { folder: join(scratch, "cli-queue"), load: () => 0, cores: () => 1, clock: new FakeClock(), every: () => () => undefined },
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", "prove", "--dir", repo, "--base", base, "--out", out()]);
    } finally {
      await chmod(paths.configDir, 0o700);
    }
    expect(output).toContain("Proved:");
    expect(failed).toBe(false);
    expect(await readdir(paths.stateDir).catch(() => [])).toEqual([]);
  });
});

describe("klyro prove with the changed tests first", () => {
  const ALL = "node cmd.mjs all";
  const OWN = "node cmd.mjs own";
  /** Does what $DOES says for this command, at the head or without the change; passes at the head and fails without the change by default. */
  const CMD = `import { appendFileSync, readFileSync } from "node:fs";
const [name, ...files] = process.argv.slice(2);
const at = readFileSync("src/a.txt", "utf8").trim() === "new" ? "head" : "base";
if (process.env.SEEN) appendFileSync(process.env.SEEN, JSON.stringify({ run: name + ":" + at, files }) + "\\n");
const does = JSON.parse(process.env.DOES ?? "{}")[name + ":" + at] ?? (at === "head" ? "pass" : "fail");
if (does === "edit") appendFileSync("README.md", "touched\\n");
if (does === "litter") appendFileSync("src/gone.gen", "made\\n");
if (does === "hang") {
  console.log("hanging");
  setInterval(() => {}, 1000);
} else process.exit(does === "fail" ? 1 : 0);
`;
  type Does = "pass" | "fail" | "hang" | "edit" | "litter";
  type RunName = "all:head" | "own:head" | "own:base" | "all:base";
  const settings = (over: object = {}) => JSON.stringify({ version: 1, command: ["node", "cmd.mjs", "all"], changedTests: ["node", "cmd.mjs", "own"], ...over });
  const files = (proof = settings()): Files => ({ ".klyro/proof.json": proof, "cmd.mjs": CMD, "src/a.txt": "old\n", "README.md": "hi\n" });
  // The suite itself may run inside a proof, which sets this for its test command.
  const { [TURN_ENV]: _held, ...env } = gitEnv as NodeJS.ProcessEnv;

  interface Options {
    readonly does?: Partial<Record<RunName, Does>>;
    /** The load a queue reads: calm in every wait, and this once a run hung. Without it there is no queue. */
    readonly loadAfterHang?: number;
    /** What happens when a run hangs: its timeout by default. */
    readonly onHang?: "timeout" | "signal";
    readonly deps?: Partial<ProveDeps>;
  }

  /** Runs a proof and lists its runs as they start. */
  async function first(base: string, options: Options = {}) {
    const lines: string[] = [];
    const runs: string[] = [];
    let hung = false;
    let fire: (() => void) | undefined;
    let signal: ((s: NodeJS.Signals) => void) | undefined;
    const queue: ProveQueue = { folder: join(scratch, `queue-${n}`), load: () => (hung ? (options.loadAfterHang ?? 0) : 1), cores: () => 10, clock: new FakeClock(), every: () => () => undefined };
    const deps: ProveDeps = {
      run: runProcess,
      env: { ...env, DOES: JSON.stringify(options.does ?? {}), SEEN: join(scratch, `seen-${n}`) },
      clock: new FakeClock(),
      out: (line) => lines.push(line),
      signals: (handler) => {
        signal = handler;
        return () => undefined;
      },
      after: (ms, fn) => {
        if (ms !== KILL_GRACE_MS) fire = fn;
        return () => undefined;
      },
      spawn: ((program: string, args: string[], o: object) => {
        runs.push(`${args[1] ?? program}:${readFileSync(join(repo, "src/a.txt"), "utf8").trim() === "new" ? "head" : "base"}`);
        const child = spawn(program, args, o);
        child.stdout?.once("data", () => {
          hung = true;
          if (options.onHang === "signal") signal?.("SIGTERM");
          else fire?.();
        });
        return child;
      }) as unknown as NonNullable<ProveDeps["spawn"]>,
      ...(options.loadAfterHang !== undefined ? { queue } : {}),
      ...options.deps,
    };
    const end = await prove({ dir: repo, base, out: out() }, deps);
    return { end, lines, runs };
  }

  const expectClean = async () => {
    expect(await readFile(join(repo, "src/a.txt"), "utf8")).toBe("new\n");
    expect(await status()).toBe("");
    expect(await present(await journalPath())).toBe(false);
  };

  /** What klyro check report makes of the result file: it must take it. */
  async function reported(base: string) {
    const parsed = parseProofResult(await readFile(out(), "utf8"));
    if (!("result" in parsed)) throw new Error(parsed.problems.join("; "));
    const plan = await proofPlan((args) => runProcess("git", ["-C", repo, ...args], { env: gitEnv }), (await git(repo, "merge-base", base, "HEAD")).trim(), "HEAD");
    expect(proofRefusal(parsed.result, plan)).toBeUndefined();
    return { status: settleProof(parsed.result, plan), block: renderProofBlock(parsed.result, plan, parsed.result.head).split("\n"), short: parsed.result.mergeBase.slice(0, 7) };
  }

  it("proves by a changed test that fails without the change, and runs nothing after it", async () => {
    const base = await pr(files(), proving);
    const { end, lines, runs } = await first(base);
    expect(end.code).toBe(0);
    expect(runs).toEqual(["all:head", "own:head", "own:base"]);
    expect(lines).toEqual([`Proved: \`${OWN}\` passes at the head and fails without the change (1 file reverted)`]);
    const result = await readResult();
    expect(result).toMatchObject({ version: 1, outcome: "proved", command: ["node", "cmd.mjs", "all"], changedTests: ["node", "cmd.mjs", "own"] });
    expect(result.runs).toEqual({ head: { code: 0, timedOut: false, seconds: 0 }, filesAtHead: { code: 0, timedOut: false, seconds: 0 }, filesReverted: { code: 1, timedOut: false, seconds: 0 } });
    await expectClean();

    const { status: settled, block, short } = await reported(base);
    expect(settled).toMatchObject({ state: "success", description: `Proved: \`${OWN}\` fails without the change (1 file reverted)` });
    expect(block.slice(2)).toEqual([
      `- Proved: \`${OWN}\` fails without the change (1 file reverted)`,
      `- Test command: \`${ALL}\``,
      `- Changed tests first: \`${OWN}\` with 1 file`,
      "- Tests kept at the head: 1 (test/a.test.txt)",
      `- Files reverted to ${short}: 1 (src/a.txt)`,
      "- Runs: head exit 0 in 0 s; changed tests at the head exit 0 in 0 s; changed tests without the change exit 1 in 0 s",
    ]);
  });

  it("gives the command exactly the added and modified test files, each as one unchanged argument", async () => {
    const odd = ["test/$(x).test.txt", "test/*.test.txt", "test/;.test.txt", "test/a b.test.txt", "test/mod.test.txt"];
    const base = await pr({ ...files(), "test/gone.test.txt": "x\n", "test/mod.test.txt": "x\n", "test/same.test.txt": "x\n" }, { "src/a.txt": "new\n", "test/gone.test.txt": null, ...Object.fromEntries(odd.map((f) => [f, "t\n"])) });
    expect((await first(base)).end.code).toBe(0);
    const seen = (await readFile(join(scratch, `seen-${n}`), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as unknown);
    expect(seen).toEqual([
      { run: "all:head", files: [] },
      { run: "own:head", files: odd },
      { run: "own:base", files: odd },
    ]);
    expect((await readResult()).tests).toContain("test/gone.test.txt");
    expect((await reported(base)).block).toContain(`- Changed tests first: \`${OWN}\` with 5 files`);
  });

  it("runs every test when the changed ones pass without the change, and that run decides", async () => {
    let base = await pr(files(), proving);
    const proved = await first(base, { does: { "own:base": "pass" } });
    expect(proved.end.code).toBe(0);
    expect(proved.runs).toEqual(["all:head", "own:head", "own:base", "all:base"]);
    expect(proved.lines).toEqual([`Proved: \`${ALL}\` passes at the head and fails without the change (1 file reverted)`]);
    await expectClean();
    let report = await reported(base);
    expect(report.status.description).toBe(`Proved: \`${ALL}\` fails without the change (1 file reverted)`);
    expect(report.block.at(-1)).toBe("- Runs: head exit 0 in 0 s; changed tests at the head exit 0 in 0 s; changed tests without the change exit 0 in 0 s; without the change exit 1 in 0 s");

    // The same for a command that finds no test without the change and passes then.
    base = await pr(files(), proving);
    const not = await first(base, { does: { "own:base": "pass", "all:base": "pass" } });
    expect(not.end.code).toBe(1);
    expect(not.runs).toEqual(["all:head", "own:head", "own:base", "all:base"]);
    expect(not.lines[0]).toBe(`Not proved: \`${ALL}\` passes without the change: no test fails when the PR's non-test files are reverted`);
    await expectClean();
    report = await reported(base);
    expect(report.status).toMatchObject({ state: "failure", description: `Not proved: \`${ALL}\` passes without the change, so no test depends on it` });
  });

  it("runs every test without the change when the changed ones fail by themselves at the head", async () => {
    const alone = "The changed tests do not pass by themselves at the head; running every test without the change.";
    let base = await pr(files(), proving);
    const proved = await first(base, { does: { "own:head": "fail" } });
    expect(proved.end.code).toBe(0);
    expect(proved.runs).toEqual(["all:head", "own:head", "all:base"]);
    expect(proved.lines).toEqual([alone, `Proved: \`${ALL}\` passes at the head and fails without the change (1 file reverted)`]);
    expect((await reported(base)).block).toContain("- Runs: head exit 0 in 0 s; changed tests at the head exit 1 in 0 s; without the change exit 1 in 0 s");

    // A command that always fails, and one that does not exist, prove nothing.
    for (const [proof, code] of [[settings(), 1], [settings({ changedTests: ["./no-such-program"] }), 127]] as const) {
      base = await pr(files(proof), proving);
      const not = await first(base, { does: { "own:head": "fail", "all:base": "pass" } });
      expect(not.end.code).toBe(1);
      expect(not.lines[0]).toBe(alone);
      expect(not.runs.at(-1)).toBe("all:base");
      expect(not.runs).toHaveLength(3);
      expect(await readResult()).toMatchObject({ outcome: "not-proved", runs: { filesAtHead: { code } } });
      await expectClean();
    }
  });

  it("could not prove when the changed tests time out by themselves at the head, and reverts nothing", async () => {
    const calm = `Could not prove now: ${OWN} timed out at the head after 10 min, though every test passed there. Nothing was reverted; see whether a changed test hangs when it runs without the others.`;
    const high = `Could not prove now: ${OWN} timed out at the head while the machine was busy (load average 28.00 on 10 cores). This says nothing about the change; run klyro prove again later.`;
    const base = await pr(files(), proving);
    for (const [load, line] of [[28, high], [1, calm], [undefined, calm]] as const) {
      await writeFile(out(), "an earlier proof\n");
      const { end, lines, runs } = await first(base, { does: { "own:head": "hang" }, ...(load !== undefined ? { loadAfterHang: load } : {}) });
      expect(end).toEqual({ code: COULD_NOT_PROVE });
      expect(lines).toEqual([line, "Last lines of its output:", "  hanging"]);
      expect(runs).toEqual(["all:head", "own:head"]);
      expect(await present(out())).toBe(false);
      await expectClean();
    }
  });

  it("follows today's rules for a timeout without the change, in either run", async () => {
    const cases = [
      { does: { "own:base": "hang" }, command: OWN },
      { does: { "own:base": "pass", "all:base": "hang" }, command: ALL },
    ] as const;
    for (const { does, command } of cases) {
      const base = await pr(files(), proving);
      await writeFile(out(), "an earlier proof\n");
      const busy = await first(base, { does, loadAfterHang: 28 });
      expect(busy.end).toEqual({ code: COULD_NOT_PROVE });
      expect(busy.lines[0]).toBe(`Could not prove now: ${command} timed out without the change while the machine was busy (load average 28.00 on 10 cores). This says nothing about the change; run klyro prove again later.`);
      expect(await present(out())).toBe(false);
      await expectClean();

      const calm = await first(base, { does, loadAfterHang: 1 });
      expect(calm.end.code).toBe(0);
      expect(calm.lines).toEqual([`Proved: \`${command}\` passes at the head and fails without the change (1 file reverted) (timed out without the change)`]);
      expect((await reported(base)).status.description).toBe(`Proved: \`${command}\` fails without the change (1 file reverted) (timed out without the change)`);
      await expectClean();
    }
  });

  it("goes straight to every test when the files or the settings allow no run of the changed ones", async () => {
    const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`test/f${i}.test.txt`, "t\n"]));
    const cases: [Files, Files][] = [
      [files(settings({ tests: ["*.test.txt", "test/**"] })), { ...proving, "-x.test.txt": "t\n" }],
      [files(), { "src/a.txt": "new\n", ...many }],
      [{ ...files(), "package.json": "{}\n" }, { ...proving, "package.json": "{ }\n" }],
      [files(), { ...proving, "web/package-lock.json": "{}\n" }],
    ];
    for (const [baseSet, change] of cases) {
      const base = await pr(baseSet, change);
      const { end, lines, runs } = await first(base);
      expect(end.code).toBe(0);
      expect(runs).toEqual(["all:head", "all:base"]);
      expect(lines[0]).toContain(`Proved: \`${ALL}\``);
      expect((await reported(base)).block.filter((line) => /changed tests/i.test(line))).toEqual([]);
      await expectClean();
    }
    const base = await pr({ ...files(), "test/old.test.txt": "x\n" }, { "src/a.txt": "new\n", "test/old.test.txt": null });
    const skipped = await first(base);
    expect(skipped.lines).toEqual(["Skipped: the PR adds or changes no test file."]);
    expect(skipped.runs).toEqual([]);
    expect(await readResult()).not.toHaveProperty("changedTests");
  });

  it("decides the run of the changed tests from the settings and the files alone", () => {
    const parsed = parseProofSettings(settings());
    if (!("settings" in parsed)) throw new Error(parsed.problem);
    const src: ChangedFile = { path: "src/a.ts", status: "M" };
    const run = (tests: ChangedFile[], reverted: ChangedFile[] = [src]) => changedTestsRun(parsed.settings, { tests, reverted });
    const suites = (count: number): ChangedFile[] => Array.from({ length: count }, (_, i) => ({ path: `test/${i}.test.ts`, status: "A" }));
    expect(run([{ path: "test/b.test.ts", status: "M" }, { path: "test/d.test.ts", status: "D" }, { path: "test/a.test.ts", status: "A" }])).toEqual({
      command: ["node", "cmd.mjs", "own"],
      files: ["test/b.test.ts", "test/a.test.ts"],
      argv: ["node", "cmd.mjs", "own", "test/b.test.ts", "test/a.test.ts"],
    });
    expect(run(suites(100))?.files).toHaveLength(100);
    expect(run(suites(101))).toBeUndefined();
    expect(run([...suites(100), { path: "test/d.test.ts", status: "D" }])?.files).toHaveLength(100);
    expect(run([{ path: "-t.test.ts", status: "A" }])).toBeUndefined();
    expect(run([...suites(1), { path: "-t.test.ts", status: "D" }])).toBeDefined();
    for (const name of ["package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"]) {
      for (const path of [name, `web/app/${name}`]) {
        for (const status of ["A", "M", "D"] as const) expect(run(suites(1), [src, { path, status }]), path).toBeUndefined();
      }
    }
    expect(run(suites(1), [{ path: "src/my-package.json", status: "M" }])).toBeDefined();
    expect(changedTestsRun({ version: 1, command: ["x"] }, { tests: suites(1), reverted: [src] })).toBeUndefined();
  });

  it("fails the head when a run there changes a tracked file, and names that run's command", async () => {
    for (const [does, command, runs] of [
      [{ "all:head": "edit" }, ALL, ["all:head"]],
      [{ "own:head": "edit" }, OWN, ["all:head", "own:head"]],
    ] as const) {
      const base = await pr(files(), proving);
      const failed = await first(base, { does });
      expect(failed.end.code).toBe(1);
      expect(failed.lines).toEqual([`Head failed: \`${command}\` changes tracked files (README.md)`]);
      expect(failed.runs).toEqual(runs);
      expect((await readResult()).outcome).toBe("head-failed");
      await git(repo, "checkout", "-q", "--", "README.md");
      expect((await reported(base)).status.description).toBe(`Head failed: \`${command}\` changes tracked files at the head`);
      await expectClean();
    }
  });

  it("refuses an ignored file that the changed tests leave where the revert writes, changing nothing", async () => {
    const base = await pr({ ...files(), ".gitignore": "*.gen\n", "src/gone.gen": "tracked\n" }, { ...proving, "src/gone.gen": null });
    await expect(first(base, { does: { "own:head": "litter" } })).rejects.toThrow("src/gone.gen is on disk but not tracked at HEAD, and the revert would overwrite or delete it, left by the head run; nothing was changed");
    expect(await readFile(join(repo, "src/gone.gen"), "utf8")).toBe("made\n");
    expect(await present(out())).toBe(false);
    await expectClean();
    await unlink(join(repo, "src/gone.gen"));
  });

  it("stops on a signal in each run after the first, with every file at the head and no journal", async () => {
    const cases: [Options["does"] & object, string[]][] = [
      [{ "own:head": "hang" }, ["all:head", "own:head"]],
      [{ "own:base": "hang" }, ["all:head", "own:head", "own:base"]],
      [{ "own:base": "pass", "all:base": "hang" }, ["all:head", "own:head", "own:base", "all:base"]],
    ];
    const base = await pr(files(), proving);
    for (const [does, runs] of cases) {
      const stopped = await first(base, { does, onHang: "signal" });
      expect(stopped.end).toEqual({ code: 143 });
      expect(stopped.runs).toEqual(runs);
      expect(stopped.lines).toEqual(["Interrupted by SIGTERM; the worktree is restored."]);
      expect(await present(out())).toBe(false);
      await expectClean();
    }
  });

  it("restores with --restore after klyro prove was killed in either run without the change", async () => {
    const base = await pr(files(), proving);
    for (const [does, at] of [[{ "own:base": "hang" }, 3], [{ "own:base": "pass", "all:base": "hang" }, 4]] as const) {
      // A klyro prove that does not hear of its last run's end, under a pid that is gone, is as good as killed.
      let count = 0;
      let last: ChildProcess | undefined;
      const unheard = new Map<string, (code: number | null, signal: NodeJS.Signals | null) => void>();
      const deaf = ((program: string, args: string[], o: object) => {
        const child = spawn(program, args, o);
        if (++count < at) return child;
        last = child;
        return { pid: child.pid, stdout: child.stdout, stderr: child.stderr, on: (event: string, fn: () => void) => unheard.set(event, fn) };
      }) as unknown as NonNullable<ProveDeps["spawn"]>;
      let over = false;
      const killed = first(base, { does, deps: { spawn: deaf, pid: 999_999 } }).finally(() => {
        over = true;
      });
      // Until the journal names the last run's group: only the test's own time limit bounds this.
      const journal = await journalPath();
      const pgid = async () => (JSON.parse(await readFile(journal, "utf8").catch(() => "{}")) as { pgid?: number }).pgid;
      while (!over && (last?.pid === undefined || (await pgid()) !== last.pid)) await new Promise((resolve) => setImmediate(resolve));
      expect(over).toBe(false);
      expect(JSON.parse(await readFile(journal, "utf8"))).toMatchObject({ pid: 999_999, pgid: last?.pid });
      const ended = new Promise((resolve) => last?.once("exit", (_code, signal) => resolve(signal)));
      expect(await readFile(join(repo, "src/a.txt"), "utf8")).toBe("old\n");
      const h = harness();
      expect((await prove({ dir: repo, restore: true }, h.deps)).code).toBe(0);
      expect(h.lines.join("\n")).toContain("Restored 1 file");
      expect(await ended).toBe("SIGKILL");
      await expectClean();
      // Let the run that stood in for the killed one hear of it, so nothing of it outlives the test.
      unheard.get("exit")?.(null, "SIGKILL");
      unheard.get("close")?.(null, "SIGKILL");
      await killed;
      await expectClean();
    }
  });
});

describe("klyro prove where the proof is made in CI", () => {
  const IN_CI = JSON.stringify({ version: 1, command: ["node", "check.mjs"], ci: { artifact: "my-proof.v1" } });
  const LINE = "This repo's proof is made in CI, so no test runs here. Take the result of the pull request's head from the artifact my-proof.v1 of its CI run; use --here only when your manager says so.";
  // The suite itself may run inside a proof, which sets this for its test command.
  const { [TURN_ENV]: _held, ...env } = gitEnv as NodeJS.ProcessEnv;

  /** Deps that record every program started and whether the queue was asked for anything. */
  function watched(over: Partial<ProveDeps> = {}) {
    const programs: string[] = [];
    const spawned: string[] = [];
    let asked = 0;
    const folder = join(scratch, `ci-queue-${n}`);
    const queue: ProveQueue = {
      get folder() {
        asked += 1;
        return folder;
      },
      load: () => {
        asked += 1;
        return 0;
      },
      cores: () => 1,
      clock: new FakeClock(),
      every: () => () => undefined,
    };
    const h = harness({
      env,
      queue,
      run: (program, args, options) => {
        programs.push(program);
        return runProcess(program, args, options);
      },
      spawn: ((program: string, args: string[], o: object) => {
        spawned.push([program, ...args].join(" "));
        return spawn(program, args, o);
      }) as unknown as NonNullable<ProveDeps["spawn"]>,
      ...over,
    });
    return { ...h, programs, spawned, asked: () => asked };
  }

  it("runs nothing, writes nothing, names the artifact and ends with 69", async () => {
    const base = await pr(baseFiles(IN_CI), proving);
    const w = watched();
    expect(await prove({ dir: repo, base, out: out() }, w.deps)).toEqual({ code: 69 });
    expect(PROVED_IN_CI).toBe(69);
    expect(w.lines).toEqual([LINE]);
    expect(new Set(w.programs)).toEqual(new Set(["git"]));
    expect(w.spawned).toEqual([]);
    expect(w.asked()).toBe(0);
    expect(await present(out())).toBe(false);
    expect(await present(await journalPath())).toBe(false);
    expect(await status()).toBe("");

    await writeFile(out(), "an earlier result");
    expect((await prove({ dir: repo, base, out: out() }, watched().deps)).code).toBe(69);
    expect(await readFile(out(), "utf8")).toBe("an earlier result");
  });

  it("runs as without ci with --here, and with the turn held as in the CI job", async () => {
    const held = { ...env, [TURN_ENV]: TURN_HELD };
    for (const [options, over] of [[{ here: true }, {}], [{}, { env: held }]] as const) {
      const base = await pr(baseFiles(IN_CI), proving);
      const w = watched(over);
      expect((await prove({ dir: repo, base, out: out(), ...options }, w.deps)).code).toBe(0);
      expect(w.spawned).toEqual(["node check.mjs", "node check.mjs"]);
      expect(w.lines.at(-1)).toBe("Proved: `node check.mjs` passes at the head and fails without the change (1 file reverted)");
      const result = await readResult();
      expect(result).toMatchObject({ outcome: "proved", base, runs: { head: { code: 0 }, reverted: { code: 1 } } });
      expect(result).not.toHaveProperty("ci");
      expect(await status()).toBe("");
    }
  });

  it("still ends a skipped and an invalid proof with their result files", async () => {
    let base = await pr(baseFiles(IN_CI), { "src/a.txt": "new\n" });
    let w = watched();
    expect((await prove({ dir: repo, base, out: out() }, w.deps)).code).toBe(0);
    expect(w.lines).toEqual(["Skipped: the PR adds or changes no test file."]);
    expect((await readResult()).outcome).toBe("skipped");

    base = await pr(baseFiles(JSON.stringify({ version: 1, command: ["x"], ci: {} })), proving);
    w = watched();
    expect((await prove({ dir: repo, base, out: out() }, w.deps)).code).toBe(1);
    expect(w.lines.join("\n")).toMatch(/^Invalid: /);
    expect((await readResult()).outcome).toBe("invalid");
  });

  it("proves here when only the head has ci", async () => {
    const base = await pr(baseFiles(), { ...proving, ".klyro/proof.json": IN_CI });
    const w = watched();
    expect((await prove({ dir: repo, base, out: out() }, w.deps)).code).toBe(0);
    expect(w.spawned).toHaveLength(2);
    expect((await readResult()).outcome).toBe("proved");
  });

  it("refuses --restore with --here, and restores an interrupted proof before it says so", async () => {
    const base = await pr(baseFiles(IN_CI), proving);
    await expect(prove({ dir: repo, restore: true, here: true }, watched().deps)).rejects.toThrow("--restore takes only --dir");

    const head = (await git(repo, "rev-parse", "HEAD")).trim();
    await writeFile(join(repo, "src/a.txt"), "old\n");
    await writeFile(await journalPath(), JSON.stringify({ version: 1, pid: 999_999, pgid: null, head, paths: ["src/a.txt"] }));
    const kill = () => {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    };
    const w = watched({ kill });
    expect((await prove({ dir: repo, base, out: out() }, w.deps)).code).toBe(69);
    expect(w.lines).toEqual([`Restored 1 file to ${head.slice(0, 7)} from an interrupted klyro prove.`, LINE]);
    expect(await readFile(join(repo, "src/a.txt"), "utf8")).toBe("new\n");
    expect(await present(await journalPath())).toBe(false);
  });

  it("exits 69 through the CLI, and takes --here there", async () => {
    const base = await pr(baseFiles(IN_CI), proving);
    const before = process.exitCode;
    const cli = async (...more: string[]) => {
      let output = "";
      let failed = false;
      const program = buildProgram({
        env,
        paths: await tempPaths(),
        run: runProcess,
        out: (text) => {
          output += text;
        },
        fail: () => {
          failed = true;
        },
        interactive: async () => 0,
        clock: new FakeClock(),
        proveQueue: { folder: join(scratch, "cli-ci-queue"), load: () => 0, cores: () => 1, clock: new FakeClock(), every: () => () => undefined },
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", "prove", "--dir", repo, "--base", base, "--out", out(), ...more]);
      return { output, failed };
    };
    try {
      expect(await cli()).toEqual({ output: `${LINE}\n`, failed: false });
      expect(process.exitCode).toBe(69);
      process.exitCode = before;
      expect((await cli("--here")).output).toContain("Proved:");
      expect(process.exitCode).toBe(before);
    } finally {
      process.exitCode = before;
    }
  });

  it("refuses a ci without a usable artifact name, or with another key", () => {
    const parse = (ci: unknown) => parseProofSettings(JSON.stringify({ version: 1, command: ["x"], ci }));
    for (const artifact of ["a", "7", "klyro-proof", "A.b_c-1", "a".repeat(100)]) expect(parse({ artifact }), artifact).toMatchObject({ settings: { ci: { artifact } } });
    for (const artifact of ["", "a".repeat(101), "-a", ".a", "_a", "a b", "a/b", "a\nb", "a\n", "a;b", "$(a)", 1, null]) {
      expect(parse({ artifact }), JSON.stringify(artifact)).toEqual({ problem: expect.stringContaining("artifact") });
    }
    expect(parse({})).toEqual({ problem: expect.stringContaining("artifact") });
    expect(parse({ artifact: "a", workflow: "ci" })).toEqual({ problem: expect.stringContaining("1 extra key the schema does not allow") });
    expect(parse("klyro-proof")).toHaveProperty("problem");
  });
});

describe("the proof's shared rules", () => {
  const repoGit = (args: readonly string[]) => runProcess("git", ["-C", repo, ...args], { env: gitEnv });
  const planOf = async (base: string) => proofPlan(repoGit, (await git(repo, "merge-base", base, "HEAD")).trim(), "HEAD");

  it("plans what klyro prove does: the same skips, the invalid settings, and the same files for a run", async () => {
    const skips: [Files, Files, string][] = [
      [baseFiles(null), proving, "no .klyro/proof.json at the merge base, so the test command is unknown"],
      [baseFiles(), { "README.md": "docs\n" }, "the PR adds or changes no test file"],
      [baseFiles(), { "test/a.test.txt": "a\n" }, "the PR changes only test files, so there is nothing to revert"],
    ];
    for (const [baseSet, change, reason] of skips) {
      const plan = await planOf(await pr(baseSet, change));
      expect(plan).toMatchObject({ kind: "skipped", reason });
    }
    expect(await planOf(await pr(baseFiles("{ broken"), proving))).toMatchObject({ kind: "invalid", reason: expect.stringContaining(".klyro/proof.json at the merge base is invalid: not valid JSON") });

    const base = await pr(baseFiles(), { ...proving, "README.md": "new\n" });
    const plan = await planOf(base);
    expect(await prove({ dir: repo, base, out: out() }, harness().deps)).toMatchObject({ code: 0 });
    const result = await readResult();
    if (plan.kind !== "run") throw new Error(`expected a run plan, got ${plan.kind}`);
    expect(plan.settings.command).toEqual(result.command);
    expect(plan.classes.tests.map((f) => f.path)).toEqual(result.tests);
    expect(plan.classes.reverted.map((f) => f.path)).toEqual(result.reverted);
    expect(result.reverted).toEqual(["README.md", "src/a.txt"]);
  });

  it("reads the outcome from the runs, and gives none for runs prove never ends with", () => {
    const ok = { code: 0, timedOut: false, seconds: 1 };
    const bad = { code: 1, timedOut: false, seconds: 1 };
    const slow = { code: 143, timedOut: true, seconds: 600 };
    expect([
      outcomeOfRuns({ head: bad }),
      outcomeOfRuns({ head: slow }),
      outcomeOfRuns({ head: ok }),
      outcomeOfRuns({ head: ok, reverted: bad }),
      outcomeOfRuns({ head: ok, reverted: slow }),
      outcomeOfRuns({ head: ok, reverted: ok }),
      outcomeOfRuns({}),
      outcomeOfRuns({ head: bad, reverted: bad }),
      outcomeOfRuns({ head: slow, reverted: bad }),
      outcomeOfRuns({ reverted: bad }),
    ]).toEqual(["head-failed", "head-failed", "head-failed", "proved", "proved", "not-proved", undefined, undefined, undefined, undefined]);
  });

  it("reads the outcome from runs with the changed tests first", () => {
    const ok = { code: 0, timedOut: false, seconds: 1 };
    const bad = { code: 1, timedOut: false, seconds: 1 };
    const slow = { code: 143, timedOut: true, seconds: 600 };
    const rows: [Parameters<typeof outcomeOfRuns>[0], ReturnType<typeof outcomeOfRuns>][] = [
      [{ head: bad }, "head-failed"],
      [{ head: slow }, "head-failed"],
      [{ head: ok }, "head-failed"],
      [{ head: ok, filesAtHead: ok }, "head-failed"],
      [{ head: ok, filesAtHead: bad }, "head-failed"],
      [{ head: ok, filesAtHead: ok, filesReverted: bad }, "proved"],
      [{ head: ok, filesAtHead: ok, filesReverted: slow }, "proved"],
      [{ head: ok, filesAtHead: ok, filesReverted: ok, reverted: bad }, "proved"],
      [{ head: ok, filesAtHead: ok, filesReverted: ok, reverted: slow }, "proved"],
      [{ head: ok, filesAtHead: ok, filesReverted: ok, reverted: ok }, "not-proved"],
      [{ head: ok, reverted: bad }, "proved"],
      [{ head: ok, reverted: slow }, "proved"],
      [{ head: ok, filesAtHead: bad, reverted: bad }, "proved"],
      [{ head: ok, filesAtHead: bad, reverted: slow }, "proved"],
      [{ head: ok, reverted: ok }, "not-proved"],
      [{ head: ok, filesAtHead: bad, reverted: ok }, "not-proved"],
      // No run of klyro prove ends with these.
      [{ head: ok, filesReverted: bad }, undefined],
      [{ head: ok, filesReverted: ok, reverted: bad }, undefined],
      [{ head: ok, filesAtHead: bad, filesReverted: bad }, undefined],
      [{ head: ok, filesAtHead: ok, filesReverted: bad, reverted: bad }, undefined],
      [{ head: ok, filesAtHead: ok, filesReverted: ok }, undefined],
      [{ head: ok, filesAtHead: ok, reverted: bad }, undefined],
      [{ head: ok, filesAtHead: slow }, undefined],
      [{ head: ok, filesAtHead: slow, reverted: bad }, undefined],
      [{ head: ok, filesAtHead: { ...slow, code: 0 }, filesReverted: bad }, undefined],
      [{ head: bad, filesAtHead: ok }, undefined],
      [{ head: slow, filesReverted: bad }, undefined],
      [{ filesAtHead: ok, filesReverted: bad }, undefined],
    ];
    for (const [runs, outcome] of rows) expect(outcomeOfRuns(runs), JSON.stringify(runs)).toBe(outcome);
  });

  it("refuses a result whose runs of the changed tests are not what git's files and the settings give", () => {
    const ok = { code: 0, timedOut: false, seconds: 1 };
    const bad = { code: 1, timedOut: false, seconds: 1 };
    const changedTests = ["vitest", "run"];
    const plan = (reverted: string[], own: string[] | undefined = changedTests): ProofPlan => ({
      kind: "run",
      settings: { version: 1, command: ["./zuke", "test"], ...(own.length > 0 ? { changedTests: own } : {}) },
      classes: { tests: [{ path: "test/a.test.ts", status: "M" }], reverted: reverted.map((path) => ({ path, status: "M" })) },
    });
    const result = (over: Partial<ProofResult>, reverted = ["src/a.ts"]): ProofResult => ({
      version: 1, head: "a".repeat(40), mergeBase: "c".repeat(40), base: "origin/main", command: ["./zuke", "test"], tests: ["test/a.test.ts"], reverted, outcome: "proved", changedTests, runs: { head: ok, filesAtHead: ok, filesReverted: bad }, ...over,
    });
    expect(proofRefusal(result({}), plan(["src/a.ts"]))).toBeUndefined();
    expect(proofRefusal(result({ outcome: "head-failed", runs: { head: ok } }), plan(["src/a.ts"]))).toBeUndefined();

    const { changedTests: _none, ...without } = result({});
    const other = "the result's changedTests is not the one in .klyro/proof.json at the merge base";
    for (const wrong of [without, result({ changedTests: ["vitest"] }), result({ changedTests: ["vitest", "list"] })]) expect(proofRefusal(wrong, plan(["src/a.ts"]))).toContain(other);
    expect(proofRefusal(result({}), plan(["src/a.ts"], []))).toContain(other);

    const locked = ["package.json", "src/a.ts"];
    expect(proofRefusal(result({}, locked), plan(locked))).toContain("the result has a run of the changed tests by themselves");
    expect(proofRefusal(result({ runs: { head: ok, reverted: bad } }, locked), plan(locked))).toBeUndefined();
    expect(proofRefusal(result({ runs: { head: ok, reverted: bad } }), plan(["src/a.ts"]))).toContain("the result has no run of the changed tests by themselves");
    expect(proofRefusal(result({ outcome: "not-proved" }), plan(["src/a.ts"]))).toContain("the outcome not-proved does not follow from its runs");
  });

  it("refuses a changedTests that is empty, has an empty word or is too long", () => {
    const parse = (changedTests: unknown) => parseProofSettings(JSON.stringify({ version: 1, command: ["x"], changedTests }));
    for (const wrong of [[], ["vitest", ""], Array.from({ length: 21 }, () => "x"), "vitest"]) expect(parse(wrong), JSON.stringify(wrong)).toEqual({ problem: expect.stringContaining("changedTests") });
    expect(parse(Array.from({ length: 20 }, () => "x"))).toHaveProperty("settings");
  });

  it("defuses backticks and Klyro's markers in changedTests and the paths", () => {
    const ok = { code: 0, timedOut: false, seconds: 1 };
    const changedTests = ["x`<!`-- klyro:brief --`>", "@owner"];
    const path = "test/@`owner<!`--x.test.ts";
    const plan: ProofPlan = { kind: "run", settings: { version: 1, command: ["y"], changedTests }, classes: { tests: [{ path, status: "A" }], reverted: [{ path: "src/a.ts", status: "M" }] } };
    const result: ProofResult = { version: 1, head: "a".repeat(40), mergeBase: "c".repeat(40), base: "origin/main", command: ["y"], changedTests, tests: [path], reverted: ["src/a.ts"], outcome: "proved", runs: { head: ok, filesAtHead: ok, filesReverted: { ...ok, code: 1 } } };
    const block = renderProofBlock(result, plan, result.head);
    const settled = settleProof(result, plan).description;
    for (const text of [block, settled]) {
      expect(text).not.toContain("<!--");
      expect(text).not.toContain("@owner");
      expect(text).toContain("@\u200bowner");
    }
    // Only Klyro's own backticks are left: a pair in the verdict and one in each command's line.
    expect(settled.split("`")).toHaveLength(3);
    expect(block.split("`")).toHaveLength(7);
  });

  it("parses a result file klyro prove wrote, and refuses one with a problem", async () => {
    const base = await pr(baseFiles(), proving);
    await prove({ dir: repo, base, out: out() }, harness().deps);
    const text = await readFile(out(), "utf8");
    expect(parseProofResult(text)).toMatchObject({ result: { outcome: "proved", tests: ["test/a.test.txt"] } });
    const good = JSON.parse(text) as Record<string, unknown>;
    const refused: [Record<string, unknown>, string][] = [
      [{ ...good, extra: 1 }, "extra"],
      [{ ...good, version: 2 }, "version"],
      [{ ...good, head: "abc1234" }, "head"],
      [{ ...good, base: "main" }, "base"],
      [{ ...good, outcome: "passed" }, "outcome"],
    ];
    for (const [file, problem] of refused) {
      const parsed = parseProofResult(JSON.stringify(file));
      expect(parsed).toHaveProperty("problems");
      expect(JSON.stringify(parsed)).toContain(problem);
    }
    expect(parseProofResult("not json")).toEqual({ problems: [expect.stringContaining("not valid JSON")] });
  });

  it("writes a block with only what the plan has", () => {
    const head = "a".repeat(40);
    const result = (over: Partial<ProofResult>): ProofResult => ({ version: 1, head, mergeBase: "c".repeat(40), base: "origin/main", command: [], tests: [], reverted: [], outcome: "skipped", runs: {}, ...over });
    const noSettings: ProofPlan = { kind: "skipped", reason: "no .klyro/proof.json at the merge base, so the test command is unknown", command: [], tests: [], reverted: [] };
    expect(renderProofBlock(result({}), noSettings, head)).toBe("### Proof: skipped on aaaaaaa\n\n- Skipped: no .klyro/proof.json at the merge base, so the test command is unknown");
    const noTest: ProofPlan = { kind: "skipped", reason: "the PR adds or changes no test file", command: ["./zuke", "test"], tests: [], reverted: ["src/a.ts"] };
    expect(renderProofBlock(result({}), noTest, head)).toBe("### Proof: skipped on aaaaaaa\n\n- Skipped: the PR adds or changes no test file\n- Test command: `./zuke test`");
    const invalid: ProofPlan = { kind: "invalid", reason: ".klyro/proof.json at the merge base is invalid: not valid JSON (x)" };
    expect(renderProofBlock(result({ outcome: "invalid" }), invalid, head)).toBe(
      "### Proof: not passed on aaaaaaa\n\n- Invalid: .klyro/proof.json at the merge base is invalid\n- Problem: .klyro/proof.json at the merge base is invalid: not valid JSON (x)",
    );
    const reverted = Array.from({ length: 12 }, (_, i) => ({ path: `src/f${i}.ts`, status: "M" as const }));
    const run: ProofPlan = { kind: "run", settings: { version: 1, command: ["./zuke", "test"] }, classes: { tests: [{ path: "test/@`owner<!`--x.test.ts", status: "A" }], reverted } };
    const block = renderProofBlock(
      result({ outcome: "proved", command: ["./zuke", "test"], runs: { head: { code: 0, timedOut: false, seconds: 12 }, reverted: { code: 1, timedOut: true, seconds: 600 } } }),
      run,
      head,
    );
    expect(block.split("\n")).toEqual([
      "### Proof: passed on aaaaaaa",
      "",
      "- Proved: `./zuke test` fails without the change (12 files reverted) (timed out without the change)",
      "- Test command: `./zuke test`",
      "- Tests kept at the head: 1 (test/@\u200bownerx.test.ts)",
      `- Files reverted to ccccccc: 12 (${reverted.slice(0, 10).map((f) => f.path).join(", ")} and 2 more)`,
      "- Runs: head exit 0 in 12 s; without the change exit 1 in 600 s, timed out",
    ]);
  });

  it("leaves changelog entries out of both lists", () => {
    const test = { path: "test/a.test.ts", status: "A" as const };
    const entry = { path: "changes/x.md", status: "A" as const };
    expect(skipReason(classify([test, entry], undefined))).toBe("the PR changes only test files, so there is nothing to revert");
    const both = classify([{ path: "src/a.ts", status: "M" }, { path: "test/a.test.ts", status: "M" }, entry], undefined);
    expect(both.reverted).toEqual([{ path: "src/a.ts", status: "M" }]);
    expect(both.tests).toEqual([{ path: "test/a.test.ts", status: "M" }]);
    expect(skipReason(classify([entry], undefined))).toBe("the PR adds or changes no test file");
    const globbed = classify([test, entry], ["test/**", "**/*.md"]);
    expect(globbed.tests).toEqual([test]);
    expect(globbed.reverted).toEqual([]);
  });

  it("still reverts files in changes/ that are not entries", () => {
    for (const path of ["changes/README.md", "changes/sub/x.md", "changes/x.txt"]) {
      const c = classify([{ path: "test/a.test.ts", status: "A" }, { path, status: "M" }], undefined);
      expect(c.reverted.map((f) => f.path)).toEqual([path]);
      expect(skipReason(c)).toBeUndefined();
    }
  });

  it("plans a run without the changelog entry, and refuses an older result that reverted it", async () => {
    const base = await pr({ ...baseFiles(), "src/a.ts": "a\n", "test/a.test.ts": "t\n" }, { "src/a.ts": "b\n", "test/a.test.ts": "u\n", "changes/x.md": "---\ntype: fix\n---\nx\n" });
    const plan = await planOf(base);
    expect(plan.kind).toBe("run");
    if (plan.kind !== "run") return;
    expect(plan.classes.reverted.map((f) => f.path)).toEqual(["src/a.ts"]);
    const result = (reverted: string[]): ProofResult => ({
      version: 1,
      head: "a".repeat(40),
      mergeBase: "c".repeat(40),
      base,
      command: ["node", "check.mjs"],
      tests: ["test/a.test.ts"],
      reverted,
      outcome: "proved",
      runs: { head: { code: 0, timedOut: false, seconds: 1 }, reverted: { code: 1, timedOut: false, seconds: 1 } },
    });
    expect(proofRefusal(result(["src/a.ts", "changes/x.md"]), plan)).toContain("differ from git's");
    expect(proofRefusal(result(["src/a.ts"]), plan)).toBeUndefined();
  });
});

describe("runGroup", () => {
  it("kills the whole group on timeout, a child that ignores SIGTERM included", async () => {
    const timers: { ms: number; fn: () => void }[] = [];
    const handle = runGroup({
      spawn,
      after: (ms, fn) => {
        timers.push({ ms, fn });
        return () => undefined;
      },
      kill: (pid, signal) => process.kill(pid, signal),
      command: ["sh", "-c", "(trap '' TERM; exec sleep 30) & echo started; wait"],
      cwd: scratch,
      env: process.env,
      timeoutMs: 60_000,
    });
    const pgid = handle.pgid ?? 0;
    expect(pgid).toBeGreaterThan(1);
    timers.find((t) => t.ms === 60_000)?.fn();
    const run = await handle.done;
    expect(run.timedOut).toBe(true);
    let gone: string | undefined;
    // The killed sleep may stay a zombie until init reaps it: wait for that on a deadline, not a fixed number of turns.
    const deadline = Date.now() + 10_000;
    while (gone === undefined && Date.now() < deadline) {
      try {
        process.kill(-pgid, 0);
        await new Promise((r) => setTimeout(r, 10));
      } catch (error) {
        gone = (error as NodeJS.ErrnoException).code;
      }
    }
    expect(gone).toBe("ESRCH");
  });
});

describe("the worker's sandbox", () => {
  it("runs klyro prove inside it: no excluded command matches and no deny rule refuses it", () => {
    const call = "klyro prove --base origin/main --out /tmp/x.json";
    const matches = (pattern: string) => (pattern.endsWith(" *") ? call.startsWith(pattern.slice(0, -1)) : call === pattern);
    expect(EXCLUDED_COMMANDS.filter(matches)).toEqual([]);
    expect(EXCLUDED_COMMANDS.some((p) => p === "klyro *" || p.startsWith("klyro prove"))).toBe(false);
    // `klyro check *` is excluded, which is why the command is not `klyro check prove`.
    expect(EXCLUDED_COMMANDS.filter((p) => matches(p) || "klyro check prove --base origin/main".startsWith(p.slice(0, -1)))).toEqual(["klyro check *"]);
    const denied = WORKER_DENY.filter((p) => (p.endsWith("*") ? call.startsWith(p.slice(0, -1)) : call === p));
    expect(denied).toEqual([]);
  });
});

/**
 * The suites whose text starts a real HTTP server, itself or through
 * test/serve-inbox.ts, sorted. `listenLocally` is the Codex session check's listener. The pattern is written so this file's own
 * source does not match it.
 */
function bindingSuites(entries: { path: string; text: string }[]): string[] {
  const binds = /\b(startInboxServer|startRemoteServer|createServer|listenLocally|startKeyRelay)\(|\.listen\(|from "\.\/serve-inbox\.js"/;
  return entries
    .filter((e) => binds.test(e.text))
    .map((e) => e.path)
    .sort();
}

const REPO = join(import.meta.dirname, "..");

/** Every file under `dir` (relative to the repo), as repo-relative POSIX paths. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(join(REPO, dir), { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(REPO, join(e.parentPath, e.name)).split(sep).join("/"))
    .sort();
}

/** The two files that hold the list of those suites. */
const LISTS = [".klyro/proof.json", "test/local-port-suites.json"] as const;

/** The paths that do not stand on exactly one line of `text`, alone. */
function notOnOwnLine(text: string, paths: readonly string[]): string[] {
  const lines = text.split("\n").map((line) => line.trim().replace(/,$/, ""));
  return paths.filter((path) => lines.filter((line) => line === JSON.stringify(path)).length !== 1);
}

describe("Klyro's own proof settings", () => {
  let listed: string[] = [];
  let tests: string[] = [];
  let notTests: string[] = [];

  beforeAll(async () => {
    listed = await readLocalPortSuites();
    const parsed = parseProofSettings(await readFile(join(REPO, ".klyro", "proof.json"), "utf8"));
    if (!("settings" in parsed)) throw new Error(parsed.problem);
    tests = parsed.settings.tests ?? [];
    notTests = parsed.settings.notTests ?? [];
  });

  it("finds an unlisted suite that starts a server", () => {
    const fixture = "await startInbox" + "Server({";
    expect(bindingSuites([{ path: "test/x.test.ts", text: fixture }, { path: "test/y.test.ts", text: "nothing" }])).toEqual(["test/x.test.ts"]);
  });

  it("finds an unlisted suite that starts one through the shared helper", () => {
    const fixture = "import { serve } from \"./serve-" + "inbox.js\";";
    expect(bindingSuites([{ path: "test/x.test.ts", text: fixture }])).toEqual(["test/x.test.ts"]);
  });

  it("lists exactly the suites that bind a local port, sorted", async () => {
    const suites = [...(await filesUnder("test")).filter((f) => f.endsWith(".test.ts")), ...(await filesUnder("web/src")).filter((f) => /\.test\.tsx?$/.test(f))];
    expect(suites).toContain("test/proof.test.ts");
    const entries = await Promise.all(suites.map(async (path) => ({ path, text: await readFile(join(REPO, path), "utf8") })));
    const found = bindingSuites(entries);
    expect(found).not.toContain("test/proof.test.ts");
    expect(found).toEqual(listed);
    expect(listed).toEqual([...listed].sort());
  });

  it("runs ./zuke proof", async () => {
    const text = await readFile(join(REPO, ".klyro", "proof.json"), "utf8");
    const parsed = parseProofSettings(text);
    expect("settings" in parsed && parsed.settings.command).toEqual(["./zuke", "proof"]);
    expect(JSON.parse(text)).toEqual({
      version: 1,
      // CI's job `proof` makes the proof and keeps it as this artifact. Away from `tests`, which other changes edit.
      ci: { artifact: "klyro-proof" },
      command: ["./zuke", "proof"],
      // Vitest must pass where it finds no test in the files: a run that fails for that would count as proof.
      changedTests: ["./node_modules/.bin/vitest", "run", "--bail=1", "--passWithNoTests"],
      timeoutMinutes: 20,
      tests: ["test/**", "web/src/**/*.test.{ts,tsx}"],
      // The next tests hold what is in it and how it is written.
      notTests: expect.any(Array),
    });
  });

  it("leaves out exactly the suites that bind a local port, each on a line of its own in both files", async () => {
    expect(notTests).toEqual(listed);
    for (const file of LISTS) expect(notOnOwnLine(await readFile(join(REPO, file), "utf8"), listed), file).toEqual([]);
  });

  it("finds two paths on one line", () => {
    expect(notOnOwnLine('[\n  "test/a.test.ts",\n  "test/b.test.ts"\n]\n', ["test/a.test.ts", "test/b.test.ts"])).toEqual([]);
    expect(notOnOwnLine('[\n  "test/a.test.ts", "test/b.test.ts",\n  "test/c.test.ts"\n]\n', ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"])).toEqual(["test/a.test.ts", "test/b.test.ts"]);
  });

  it("merges two branches that each add a suite, with one entry between them, without a conflict", async () => {
    const dir = await mkdtemp(join(root, "lists-"));
    const real = await Promise.all(LISTS.map(async (file) => ({ file, text: await readFile(join(REPO, file), "utf8") })));
    const [first = "", second = ""] = listed.slice(3, 5);
    const write = async (before?: string, added?: string) => {
      for (const { file, text } of real) {
        const lines = text.split("\n");
        const at = lines.findIndex((line) => line.trim() === `"${before}",`);
        if (before !== undefined) expect(at, file).toBeGreaterThan(0);
        if (before !== undefined && added !== undefined) lines.splice(at, 0, (lines[at] ?? "").replace(before, added));
        await writeFile(join(dir, file), lines.join("\n"));
      }
    };
    for (const file of LISTS) await mkdir(join(dir, file, ".."), { recursive: true });
    await git(dir, "init", "-q", "-b", "main");
    await write();
    await git(dir, "add", "-A");
    await git(dir, "commit", "-qm", "base");
    // One suite before the fourth entry and one before the fifth: the fourth stands between them.
    for (const [branch, before, added] of [["one", first, "test/new-one.test.ts"], ["two", second, "test/new-two.test.ts"]] as const) {
      await git(dir, "checkout", "-q", "-b", branch, "main");
      await write(before, added);
      await git(dir, "commit", "-qam", branch);
    }
    await git(dir, "merge", "-q", "--no-edit", "one");

    const want = [...listed.slice(0, 3), "test/new-one.test.ts", first, "test/new-two.test.ts", ...listed.slice(4)];
    const merged = await Promise.all(LISTS.map((file) => readFile(join(dir, file), "utf8")));
    expect(parseProofSettings(merged[0] ?? "")).toMatchObject({ settings: { notTests: want } });
    expect(JSON.parse(merged[1] ?? "")).toEqual(want);
  });

  it("names the artifact that the CI job uploads", async () => {
    const parsed = parseProofSettings(await readFile(join(REPO, ".klyro", "proof.json"), "utf8"));
    const workflow = await readFile(join(REPO, ".github", "workflows", "ci.yml"), "utf8");
    const job = workflow.split(/^ {2}(?=[A-Za-z]\w*:$)/m).find((text) => text.startsWith("proof:")) ?? "";
    const names = [...job.matchAll(/uses: actions\/upload-artifact@[^\n]*\n\s+with:\n\s+name: (\S+)\n/g)].map((m) => m[1]);
    expect(names).toHaveLength(1);
    expect("settings" in parsed && parsed.settings.ci?.artifact).toBe(names[0]);
  });

  it("names the proof target and its list in build.ts and AGENTS.md", async () => {
    const build = await readFile(join(REPO, "build.ts"), "utf8");
    expect(build).toMatch(/^ {2}proof = target\(\)$/m);
    const agents = unwrap(await readFile(join(REPO, "AGENTS.md"), "utf8"));
    const item = agents.split("\n").find((line) => line.startsWith("- `.klyro/proof.json`: "));
    expect(item).toContain("`./zuke proof`");
    expect(item).toContain("`test/local-port-suites.json`");
    expect(item).toContain("`notTests`");
    expect(item).toContain("`changedTests`");
    expect(item).toContain("`--bail=1`");
    expect(item).toContain("`ci`");
    expect(agents).not.toContain("until the proof moves");
  });

  it("calls a file a test exactly when isTestPath does and it is not a listed suite", async () => {
    const files = [...(await filesUnder("test")), ...(await filesUnder("web/src"))];
    const expected = files.filter((f) => isTestPath(f) && !listed.includes(f));
    const got = classify(
      files.map((path) => ({ path, status: "M" as const })),
      tests,
      notTests,
    ).tests.map((f) => f.path);
    expect(got).toEqual(expected);
    expect(got).toContain("test/local-port-suites.json");
    for (const suite of listed) expect(got).not.toContain(suite);
  });

  it("skips a PR whose only changed tests are listed suites, and proves one that changes another", () => {
    const server = { path: "src/web/server.ts", status: "M" as const };
    expect(skipReason(classify([server, { path: "test/inbox-server.test.ts", status: "M" }], tests, notTests))).toBe("the PR adds or changes no test file");
    expect(skipReason(classify([server, { path: "test/inbox-server.test.ts", status: "M" }, { path: "test/pipeline.test.ts", status: "M" }], tests, notTests))).toBeUndefined();
  });

  it("skips a PR that changes only tests, listed suites among them, and runs once any other file changed", () => {
    const file = (path: string, status: "A" | "D" | "M" = "M") => ({ path, status });
    const suite = file("test/remote-full.test.ts");
    const other = file("test/notices.test.ts");
    const reasonOf = (...files: ReturnType<typeof file>[]) => skipReason(classify(files, tests, notTests));

    expect(reasonOf(suite)).toBe(LEFT_OUT);
    expect(reasonOf(suite, other, file("changes/x.md", "A"))).toBe(LEFT_OUT);
    expect(reasonOf(suite, file("test/notices.test.ts", "D"))).toBe(LEFT_OUT);
    expect(reasonOf(file("test/remote-full.test.ts", "D"))).toBe(LEFT_OUT);

    const server = file("src/web/server.ts");
    expect(reasonOf(server, suite)).toBe("the PR adds or changes no test file");
    expect(reasonOf(server, suite, other)).toBeUndefined();
    expect(classify([server, suite, other], tests, notTests).reverted).toEqual([server, suite]);
    expect(reasonOf(file("README.md"), suite, other)).toBeUndefined();

    expect(reasonOf(file("test/notices.test.ts", "D"))).toBe("the PR adds or changes no test file");
    expect(reasonOf(other)).toBe("the PR changes only test files, so there is nothing to revert");
  });

  it("calls no file that Klyro ships a test, so product code cannot pass without a proof", async () => {
    for (const dir of ["src", "plugin", "api", "website", "web/public"]) {
      const files = await filesUnder(dir);
      expect(files, dir).not.toEqual([]);
      expect(files.filter(isTestPath), dir).toEqual([]);
    }
  });

  it("excludes the listed suites in the proof target, and stops at the first failure", async () => {
    const build = await readFile(join(REPO, "build.ts"), "utf8");
    expect(build).toContain("test/local-port-suites.json");
    expect(build).toContain('"--exclude"');
    expect(build).toContain("suites.proofExcludeArgs(await suites.readLocalPortSuites())");
    expect(build).toContain('s.args(...excludes, "--bail=1")');
  });

  it("passes vitest one --exclude per listed suite, and nothing else", () => {
    expect(proofExcludeArgs(["test/a.test.ts", "test/b.test.ts"])).toEqual(["--exclude", "test/a.test.ts", "--exclude", "test/b.test.ts"]);
    expect(proofExcludeArgs([])).toEqual([]);
    expect(proofExcludeArgs(listed)).toEqual(listed.flatMap((suite) => ["--exclude", suite]));
  });
});
