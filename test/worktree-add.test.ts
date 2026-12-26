import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { type Runner, runProcess } from "../src/exec.js";
import { parseTicketRef } from "../src/refs.js";
import { WORKTREE_ADD_MS, Workspaces } from "../src/sessions/git.js";
import { tempDir } from "./helpers.js";

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

it("gives a worktree's checkout minutes, on a new branch and on one that is already there", async () => {
  const origin = await tempDir();
  const git = async (...args: string[]) => expect((await runProcess("git", ["-C", origin, ...args], { env })).code).toBe(0);
  await git("init", "-q", "-b", "trunk");
  await writeFile(join(origin, "a.txt"), "a\n");
  await git("add", ".");
  await git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");

  const limits: Array<number | undefined> = [];
  /** Real git without the owner's config; the clone comes from the local origin, and the fetch is answered without the network. */
  const run: Runner = async (program, args, options) => {
    const safe = { ...options, env: { ...options?.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } };
    if (program === "gh") return runProcess("git", ["clone", "-q", origin, args[3] ?? ""], safe);
    if (args.includes("fetch")) return { code: 0, stdout: "", stderr: "" };
    if (args.includes("worktree") && args.includes("add")) limits.push(options?.timeoutMs);
    return runProcess(program, args, safe);
  };
  const workspaces = new Workspaces(run, await tempDir());
  await workspaces.removeWorktree(await workspaces.ensureWorktree(parseTicketRef("o/r#6")));
  await workspaces.ensureWorktree(parseTicketRef("o/r#6"));
  expect(limits).toEqual([WORKTREE_ADD_MS, WORKTREE_ADD_MS]);
});
