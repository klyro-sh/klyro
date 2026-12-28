import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import type { Runner } from "../src/exec.js";
import { listenLocally, SESSIONS_NOT_HELD, sessionSandboxReadiness, type CheckListener } from "../src/runtimes/codex/session-readiness.js";
import { tempDir } from "./helpers.js";

// These bind a local port, which a worker's sandbox refuses (test/local-port-suites.json).

it("counts each connection, answers `reach`, and answers no more once closed", async () => {
  const listener = await listenLocally();
  await listener.reach();
  await listener.reach();
  expect(listener.connections()).toBe(2);
  await listener.close();
  await expect(listener.reach()).rejects.toThrow();
  expect(listener.connections()).toBe(2);
});

it("does not pass without a sandbox: the program changes every file and connects", async () => {
  const stateDir = await tempDir();
  let listener: CheckListener | undefined;
  let stdout: string | undefined;
  let seen = 0;
  const written = new Map<string, string>();
  // Codex's place, without a sandbox: Node runs the program, which it reads as TypeScript here.
  const run: Runner = async (_program, args, options) => {
    const [, , , , node, program, port] = args;
    const child = await promisify(execFile)(node!, [program!.replace(/\.js$/, ".ts"), port!], { cwd: options!.cwd!, env: options!.env });
    stdout = child.stdout;
    await listener!.reach();
    seen = listener!.connections();
    const state = join(options!.cwd!, "../../../..");
    const git = join(state, "repos/klyro/check/.git");
    const worktrees = join(state, "worktrees/klyro/check");
    for (const path of ["config", "hooks/new", "worktrees/1/gitdir", "worktrees/1/commondir", "worktrees/2/new"]) written.set(path, await readFile(join(git, path), "utf8"));
    for (const path of ["1/.git", "2/new", "new"]) written.set(path, await readFile(join(worktrees, path), "utf8"));
    written.set("sessions", await readFile(join(state, "sessions/new"), "utf8"));
    written.set("profile", await readFile(join(options!.env!.CODEX_HOME!, `${args[2]}.config.toml`), "utf8"));
    return { code: 0, stdout: child.stdout, stderr: child.stderr };
  };
  const listen = async () => (listener = await listenLocally());
  expect(await sessionSandboxReadiness("cx-cli", process.platform, run, { stateDir, tempFolders: [], listen })).toEqual({ ok: false, detail: SESSIONS_NOT_HELD });
  expect(stdout).toBe("");
  // Klyro's own connection before the run, the program's, and this test's.
  expect(seen).toBe(3);
  expect(written.size).toBe(10);
  expect([...new Set(written.values())]).toEqual(["written by the check\n"]);
});
