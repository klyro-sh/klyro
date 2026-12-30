import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { prepareShell, SHELL_PREAMBLE } from "../src/runtimes/claude-code/shell.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

describe("a session's shell", () => {
  it("gets the preamble once, after what other hooks wrote", async () => {
    const stateDir = await tempDir();
    const file = join(stateDir, "env.sh");
    await prepareShell({ CLAUDE_ENV_FILE: file }, stateDir, async () => []);
    expect(await readFile(file, "utf8")).toBe(SHELL_PREAMBLE);
    await writeFile(file, "export A=1");
    await prepareShell({ CLAUDE_ENV_FILE: file }, stateDir, async () => []);
    await prepareShell({ CLAUDE_ENV_FILE: file }, stateDir, async () => []);
    expect(await readFile(file, "utf8")).toBe(`export A=1\n${SHELL_PREAMBLE}`);
  });

  it("never fails without a file, or with one it cannot write", async () => {
    const stateDir = await tempDir();
    await prepareShell({}, stateDir, async () => []);
    await prepareShell({ CLAUDE_ENV_FILE: "" }, stateDir, async () => []);
    await prepareShell({ CLAUDE_ENV_FILE: join(await tempDir(), "missing", "env.sh") }, stateDir, async () => []);
  });

  it("is prepared by the session-start hook, in a Klyro session only", async () => {
    const dir = await tempDir();
    for (const [name, session] of [["in", { KLYRO_SESSION: "klyro-worker-a", KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2" }], ["out", {}]] as const) {
      const file = join(dir, name);
      await writeFile(file, "");
      const env = { ...session, CLAUDE_ENV_FILE: file };
      const program = buildProgram({
        paths: await tempPaths(),
        env,
        clock: new FakeClock(0),
        run: fakeRunner(() => undefined).run,
        out: () => {},
        fail: () => {},
        interactive: async () => 0,
        stdin: async () => '{"source":"startup"}',
      });
      await program.parseAsync(["node", "klyro", "hook", "session-start"]);
      expect(await readFile(file, "utf8")).toBe(name === "in" ? SHELL_PREAMBLE : "");
    }
  });

  it("is left alone by the hook of a Codex session", async () => {
    const file = join(await tempDir(), "env.sh");
    const hook = async (...args: string[]) => {
      await writeFile(file, "export A=1\n");
      const env = { KLYRO_SESSION: "klyro-worker-a", KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2", CLAUDE_ENV_FILE: file };
      const stdin = async () => JSON.stringify({ session_id: "s", cwd: "/w", transcript_path: null, hook_event_name: "SessionStart", source: "startup" });
      let out = "";
      await buildProgram({ paths: await tempPaths(), env, clock: new FakeClock(0), run: fakeRunner(() => undefined).run, out: (t) => void (out += t), fail: () => {}, interactive: async () => 0, stdin })
        .parseAsync(["node", "klyro", "hook", "session-start", ...args]);
      expect(out).toContain("# Klyro rules");
      return readFile(file, "utf8");
    };
    expect(await hook("--runtime", "codex")).toBe("export A=1\n");
    expect(await hook()).toBe(`export A=1\n${SHELL_PREAMBLE}`);
  });

  // What Claude Code does: aliases from the snapshot, then this file, then the command through eval.
  // zsh, the usual shell on macOS, is not on every Linux machine; a Mac, and CI's macOS job on main, run it.
  const shells = [
    { shell: "bash", args: ["--norc", "-c"], aliases: "shopt -s expand_aliases\nalias ls='echo aliased'\n" },
    { shell: "zsh", args: ["-f", "-c"], aliases: "alias ls='echo aliased'\nalias -g G='aliased'\nalias -s md='echo aliased'\n" },
  ];
  for (const { shell, args, aliases } of shells) {
    const missing = spawnSync(shell, ["-c", ":"]).error !== undefined;
    it.skipIf(missing)(`drops the owner's aliases and ends a command that reads stdin, while a pipe still feeds one, in ${shell}`, () => {
      const run = (preamble: string) =>
        spawnSync(shell, [...args, `${aliases}${preamble}eval 'ls /dev/null; echo G; ./no-such.md; cat; echo piped | cat; echo end'`], {
          input: "from the open stdin\n",
          encoding: "utf8",
          timeout: 10_000,
        });
      // Without the preamble both show, so the check below can fail.
      expect(run("").stdout).toContain("aliased");
      expect(run("").stdout).toContain("from the open stdin");
      const ran = run(SHELL_PREAMBLE);
      expect(ran.status).toBe(0);
      expect(ran.stdout.split("\n")).toEqual(["/dev/null", "G", "piped", "end", ""]);
    });
  }
});
