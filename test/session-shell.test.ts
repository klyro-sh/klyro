import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { prepareShell, SHELL_PREAMBLE } from "../src/runtimes/claude-code/shell.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

describe("a session's shell", () => {
  it("gets the preamble once, after what other hooks wrote", async () => {
    const file = join(await tempDir(), "env.sh");
    await prepareShell({ CLAUDE_ENV_FILE: file });
    expect(await readFile(file, "utf8")).toBe(SHELL_PREAMBLE);
    await writeFile(file, "export A=1");
    await prepareShell({ CLAUDE_ENV_FILE: file });
    await prepareShell({ CLAUDE_ENV_FILE: file });
    expect(await readFile(file, "utf8")).toBe(`export A=1\n${SHELL_PREAMBLE}`);
  });

  it("never fails without a file, or with one it cannot write", async () => {
    await prepareShell({});
    await prepareShell({ CLAUDE_ENV_FILE: "" });
    await prepareShell({ CLAUDE_ENV_FILE: join(await tempDir(), "missing", "env.sh") });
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

  // What Claude Code does: aliases from the snapshot, then this file, then the command through eval.
  it("drops the owner's aliases and ends a command that reads stdin, while a pipe still feeds one", () => {
    const script = `shopt -s expand_aliases\nalias ls='echo aliased'\n${SHELL_PREAMBLE}eval 'type ls; cat; echo piped | cat; echo end'`;
    const ran = spawnSync("bash", ["--norc", "-c", script], { input: "from the open stdin\n", encoding: "utf8", timeout: 10_000 });
    expect(ran.status).toBe(0);
    expect(ran.stdout).not.toContain("alias");
    expect(ran.stdout.split("\n").slice(1)).toEqual(["piped", "end", ""]);
  });
});
