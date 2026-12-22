import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runProcess } from "../src/exec.js";
import { changesWorktree, proveLockReason, runGuardHook } from "../src/plugin/guard-hook.js";
import { JOURNAL_NAME, proveInWorktree } from "../src/quality/journal.js";

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

// Above the highest pid either system gives (99,998 on macOS, 4,194,303 on Linux), so it is never in use.
const DEAD = 4_194_305;

let root = "";
let clone = "";
let worktree = "";
let journal = "";

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "klyro-prove-lock-")));
  clone = join(root, "clone");
  worktree = join(root, "wt");
  const git = (...args: string[]) => runProcess("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { env: gitEnv });
  await git("init", "-q", "-b", "main", clone);
  await git("-C", clone, "commit", "-q", "--allow-empty", "-m", "a");
  // A linked worktree, as a worker has: its .git is a file naming its own git folder.
  await git("-C", clone, "worktree", "add", "-q", "-b", "klyro/1", worktree);
  journal = join((await git("-C", worktree, "rev-parse", "--absolute-git-dir")).stdout.trim(), JOURNAL_NAME);
});

afterAll(async () => {
  if (root !== "") await rm(root, { recursive: true, force: true });
});

const withJournal = async (pid: number | null) => {
  if (pid === null) await rm(journal, { force: true });
  else await writeFile(journal, JSON.stringify({ version: 1, pid, pgid: null, head: "0".repeat(40), paths: ["src/a.ts"] }));
};

const worker = () => ({ KLYRO_ROLE: "worker", KLYRO_SESSION: "w", KLYRO_ROOT: worktree });
const bash = (command: string, env = worker()) =>
  runGuardHook("guard-bash", env, JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: worktree }), join(root, "state"), join(root, "config"));
const file = (tool: string, path: string, env = worker()) =>
  runGuardHook("guard-file", env, JSON.stringify({ tool_name: tool, tool_input: { file_path: path }, cwd: worktree }), join(root, "state"), join(root, "config"));
const denied = (output: string) => output.includes('"permissionDecision":"deny"');

describe("the guard while klyro prove runs", () => {
  it("knows a git command that changes the worktree, the index or HEAD from one that reads", () => {
    for (const command of [
      "git commit -qm docs",
      "git add -A",
      "git -C /w checkout -- src/a.ts",
      "cd /w && git stash",
      "git -c core.editor=true rebase origin/main",
      "(git reset --hard)",
      "git --no-pager restore src/a.ts",
      "git switch -c x; true",
      "git cherry-pick abc",
      "git pull",
      "git -p --git-dir=/w/.git -c a=b -C /w commit",
      "git --git-dir /w/.git commit",
      "git --work-tree . add -A",
      "git --namespace x reset --hard",
      "git --config-env a=B --attr-source HEAD --work-tree=. stash",
      "git --exec-path=/x --no-pager commit",
      "git status; git commit -m x",
      "cd git\ngit commit -m x",
    ]) {
      expect(changesWorktree(command), command).toBe(true);
    }
    for (const command of ["git status", "git --work-tree . status", "git --git-dir commit log", "git log --grep commit", "git diff HEAD", "git show HEAD:add", "klyro prove --restore", "gitx commit", "git rev-parse HEAD", "klyro worker push"]) {
      expect(changesWorktree(command), command).toBe(false);
    }
  });

  it("reads a long run of git options in linear time", () => {
    // Exponential when an option can match in two ways: `-C -A=!` as `-C <dir>`, or as two flags.
    expect(changesWorktree(`git${" -C -A=!".repeat(20_000)}`)).toBe(false);
    expect(changesWorktree("git -C ".repeat(20_000))).toBe(false);
    expect(changesWorktree(`git${" --git-dir --git-dir".repeat(20_000)}`)).toBe(false);
    expect(changesWorktree(`git${" --work-tree --a=!".repeat(20_000)} commit`)).toBe(true);
    expect(changesWorktree(`git${" -C -A=!".repeat(20_000)} commit`)).toBe(true);
  });

  it("refuses a worker's edit in the worktree and a git command that changes it while prove runs", async () => {
    await withJournal(process.pid);
    try {
      const commit = await bash("git commit -qm docs");
      expect(denied(commit)).toBe(true);
      expect(commit).toContain(`klyro prove is running in this worktree (pid ${process.pid})`);
      // The journal also exists while prove waits, before anything is put back.
      expect(commit).toContain("may have put your non-test files back to the merge base");
      // A reused pid reads as running, so the way out is named here too.
      expect(commit).toContain("klyro prove --restore");
      expect(denied(await bash("cd sub && git add docs/a.md"))).toBe(true);
      for (const tool of ["Edit", "Write", "MultiEdit"]) {
        expect(denied(await file(tool, join(worktree, "docs", "a.md"))), tool).toBe(true);
        // A relative path resolves against the session's folder.
        expect(denied(await file(tool, "docs/a.md")), tool).toBe(true);
      }
      expect(denied(await file("NotebookEdit", join(worktree, "n.ipynb")))).toBe(true);
    } finally {
      await withJournal(null);
    }
  });

  it("still lets the worker read, look at git, write outside the worktree, and restore", async () => {
    await withJournal(process.pid);
    try {
      expect(denied(await bash("git status --porcelain"))).toBe(false);
      expect(denied(await bash("git log --oneline -3"))).toBe(false);
      expect(denied(await bash("klyro prove --restore"))).toBe(false);
      expect(denied(await file("Read", join(worktree, "docs", "a.md")))).toBe(false);
      expect(denied(await file("Write", join(root, "scratch", "result.json")))).toBe(false);
      // Only workers: a manager's session is not a worktree prove runs in.
      expect(denied(await bash("git commit -qm x", { ...worker(), KLYRO_ROLE: "manager" }))).toBe(false);
    } finally {
      await withJournal(null);
    }
  });

  it("asks for klyro prove --restore when a stopped run left its journal", async () => {
    await withJournal(DEAD);
    try {
      const output = await bash("git commit -qm docs");
      expect(denied(output)).toBe(true);
      expect(output).toContain("may have left your non-test files put back to the merge base");
      expect(output).toContain("klyro prove --restore");
      expect(denied(await file("Edit", join(worktree, "a.md")))).toBe(true);
    } finally {
      await withJournal(null);
    }
  });

  it("allows everything once prove is done", async () => {
    await withJournal(null);
    expect(denied(await bash("git commit -qm docs"))).toBe(false);
    expect(denied(await file("Edit", join(worktree, "a.md")))).toBe(false);
  });

  it("reads the journal from a worktree's own git folder, and nothing it cannot use", async () => {
    await withJournal(process.pid);
    expect(proveInWorktree(worktree)).toEqual({ pid: process.pid, running: true });
    expect(proveInWorktree(worktree, () => false)).toEqual({ pid: process.pid, running: false });
    // The main clone's git folder holds no journal of the linked worktree's.
    expect(proveInWorktree(clone)).toBeUndefined();
    for (const bad of ["{ nope", JSON.stringify({ pid: "1" }), JSON.stringify({ pid: -1 }), "null"]) {
      await writeFile(journal, bad);
      expect(proveInWorktree(worktree), bad).toBeUndefined();
    }
    await withJournal(null);
    const plain = join(root, "plain");
    await mkdir(plain);
    expect(proveInWorktree(plain)).toBeUndefined();
  });

  it("fails open: an error finding the journal allows the call", () => {
    const reason = proveLockReason(worker(), { root: worktree }, () => true, () => {
      throw new Error("boom");
    });
    expect(reason).toBeUndefined();
  });
});
