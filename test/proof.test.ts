import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { After } from "../src/clock.js";
import { buildProgram } from "../src/cli.js";
import { runProcess } from "../src/exec.js";
import { unwrap } from "../src/markdown-lines.js";
import {
  classify,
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
  type ProveDeps,
  renderProofBlock,
  runGroup,
  skipReason,
} from "../src/quality/proof.js";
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

describe("Klyro's own proof settings", () => {
  let listed: string[] = [];
  let tests: string[] = [];

  beforeAll(async () => {
    listed = await readLocalPortSuites();
    const parsed = parseProofSettings(await readFile(join(REPO, ".klyro", "proof.json"), "utf8"));
    if (!("settings" in parsed)) throw new Error(parsed.problem);
    tests = parsed.settings.tests ?? [];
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
      command: ["./zuke", "proof"],
      timeoutMinutes: 20,
      tests: ["test/!(admin.test.ts|codex-session-check-port.test.ts|egress-port.test.ts|egress-proxy.test.ts|egress-ready-port.test.ts|egress-serve-port.test.ts|inbox-server.test.ts|key-relay-port.test.ts|mcp-http.test.ts|oauth.test.ts|portal-actions.test.ts|remote-full.test.ts|remote.test.ts|sandbox-inner-port.test.ts|signin.test.ts|terminal.test.ts)", "test/*/**", "web/src/**/*.test.{ts,tsx}"],
    });
  });

  it("names the proof target and its list in build.ts and AGENTS.md", async () => {
    const build = await readFile(join(REPO, "build.ts"), "utf8");
    expect(build).toMatch(/^ {2}proof = target\(\)$/m);
    const agents = unwrap(await readFile(join(REPO, "AGENTS.md"), "utf8"));
    const item = agents.split("\n").find((line) => line.startsWith("- `.klyro/proof.json`: "));
    expect(item).toContain("`./zuke proof`");
    expect(item).toContain("`test/local-port-suites.json`");
  });

  it("calls a file a test exactly when isTestPath does and it is not a listed suite", async () => {
    const files = [...(await filesUnder("test")), ...(await filesUnder("web/src"))];
    const expected = files.filter((f) => isTestPath(f) && !listed.includes(f));
    const got = classify(
      files.map((path) => ({ path, status: "M" as const })),
      tests,
    ).tests.map((f) => f.path);
    expect(got).toEqual(expected);
    expect(got).toContain("test/local-port-suites.json");
    for (const suite of listed) expect(got).not.toContain(suite);
  });

  it("skips a PR whose only changed tests are listed suites, and proves one that changes another", () => {
    const server = { path: "src/web/server.ts", status: "M" as const };
    expect(skipReason(classify([server, { path: "test/inbox-server.test.ts", status: "M" }], tests))).toBe("the PR adds or changes no test file");
    expect(skipReason(classify([server, { path: "test/inbox-server.test.ts", status: "M" }, { path: "test/pipeline.test.ts", status: "M" }], tests))).toBeUndefined();
  });

  it("skips a PR that changes only tests, listed suites among them, and runs once any other file changed", () => {
    const file = (path: string, status: "A" | "D" | "M" = "M") => ({ path, status });
    const suite = file("test/remote-full.test.ts");
    const other = file("test/notices.test.ts");
    const reasonOf = (...files: ReturnType<typeof file>[]) => skipReason(classify(files, tests));

    expect(reasonOf(suite)).toBe(LEFT_OUT);
    expect(reasonOf(suite, other, file("changes/x.md", "A"))).toBe(LEFT_OUT);
    expect(reasonOf(suite, file("test/notices.test.ts", "D"))).toBe(LEFT_OUT);
    expect(reasonOf(file("test/remote-full.test.ts", "D"))).toBe(LEFT_OUT);

    const server = file("src/web/server.ts");
    expect(reasonOf(server, suite)).toBe("the PR adds or changes no test file");
    expect(reasonOf(server, suite, other)).toBeUndefined();
    expect(classify([server, suite, other], tests).reverted).toEqual([server, suite]);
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

  it("excludes the listed suites in the proof target", async () => {
    const build = await readFile(join(REPO, "build.ts"), "utf8");
    expect(build).toContain("test/local-port-suites.json");
    expect(build).toContain('"--exclude"');
    expect(build).toContain("suites.proofExcludeArgs(await suites.readLocalPortSuites())");
    expect(build).toContain("s.args(...excludes)");
  });

  it("passes vitest one --exclude per listed suite, and nothing else", () => {
    expect(proofExcludeArgs(["test/a.test.ts", "test/b.test.ts"])).toEqual(["--exclude", "test/a.test.ts", "--exclude", "test/b.test.ts"]);
    expect(proofExcludeArgs([])).toEqual([]);
    expect(proofExcludeArgs(listed)).toEqual(listed.flatMap((suite) => ["--exclude", suite]));
  });
});
