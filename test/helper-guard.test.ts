import { closeSync, openSync } from "node:fs";
import { spawn } from "node:child_process";
import { chmod, mkdir, readdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { RunOptions, Runner, RunResult } from "../src/exec.js";
import { withoutFrontmatter } from "../src/agent-frontmatter.js";
import { runGuardHook } from "../src/plugin/guard-hook.js";
import { claudeRunHelper } from "../src/runtimes/claude-code/argv.js";
import { buildHelperPlugin, buildRolePlugin, rolePluginRoot } from "../src/runtimes/claude-code/plugin.js";
import type { HelperInput } from "../src/runtimes/types.js";
import { tempDir } from "./helpers.js";

/** The read guard of a helper that runs as its own process, the plugin that holds it, and the argv that loads it (klyro-sh/klyro#270). */

const ROOT = join(import.meta.dirname, "..");

describe("guard-helper", () => {
  let base: string;
  let root: string;
  let home: string;

  beforeEach(async () => {
    base = await tempDir();
    root = join(base, "work");
    home = join(base, "home");
    for (const dir of [join(root, "sub"), join(root, ".ssh"), join(root, "src"), join(base, "work-other"), join(base, "outside"), home]) await mkdir(dir, { recursive: true });
    await writeFile(join(root, "x.md"), "x");
    await writeFile(join(root, ".ssh", "id_rsa"), "DUMMY");
    await writeFile(join(base, "outside", "f"), "f");
    await symlink(join(base, "outside"), join(root, "link"));
    await symlink(join(base, "outside"), join(root, "sub", "link"));
    await symlink(join(base, "outside", "f"), join(root, "file-link"));
    await symlink(join(root, ".ssh", "id_rsa"), join(root, "key"));
    await symlink("loop", join(root, "loop"));
  });

  type Real = (path: string) => Promise<string>;
  const raw = (stdin: string, env: Record<string, string> = { KLYRO_ROOT: root, HOME: home }, real?: Real) =>
    runGuardHook("guard-helper", env, stdin, join(base, "state"), join(base, "config"), real !== undefined ? { realpath: real } : {});
  const call = (tool_name: string, tool_input: unknown, env?: Record<string, string>, real?: Real) => raw(JSON.stringify({ tool_name, tool_input }), env, real);
  /** The refusal's reason; throws when the call was allowed. */
  const reason = (output: string): string => {
    const { hookSpecificOutput: out } = JSON.parse(output) as { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
    expect(out).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    return out.permissionDecisionReason;
  };

  it("allows reads and searches inside the session's folder", async () => {
    expect(await call("Read", { file_path: join(root, "x.md") })).toBe("");
    expect(await call("Read", { file_path: join(await realpath(root), "x.md") })).toBe("");
    expect(await call("Read", { file_path: "x.md" })).toBe("");
    expect(await call("Read", { file_path: "sub/../x.md" })).toBe("");
    expect(await call("Read", { file_path: join(root, "missing", "y.md") })).toBe("");
    expect(await call("Grep", { pattern: "/etc/hosts ~ $x" })).toBe("");
    expect(await call("Grep", { pattern: "x", path: root })).toBe("");
    expect(await call("Grep", { pattern: "x", path: "src" })).toBe("");
    for (const pattern of ["src/**/*.ts", "*.{ts,md}", "**/*", "x.md", `${root}/**`]) expect(await call("Glob", { pattern }), pattern).toBe("");
    expect(await call("Glob", { pattern: "*.ts", path: "src" })).toBe("");
  });

  it("checks the path a Grep names, not each file the search visits (SPEC \"Not covered\")", async () => {
    expect(reason(await call("Grep", { pattern: "KEY", path: ".ssh" }))).toMatch(/credentials/);
    expect(await call("Grep", { pattern: "KEY", path: "." })).toBe("");
  });

  it("allows the home forms when they name a file inside the session's folder", async () => {
    const env = { KLYRO_ROOT: root, HOME: root };
    for (const file_path of ["~/x.md", "$HOME/x.md", "${HOME}/x.md"]) expect(await call("Read", { file_path }, env), file_path).toBe("");
  });

  it("refuses a path outside the session's folder", async () => {
    for (const file_path of ["/etc/hosts", "~/x.md", "$HOME/x.md", "${HOME}/x.md", "../outside/f", "file-link", join(root, "file-link"), "link/f", "link/../outside/f", `${root}-other/f`]) {
      expect(reason(await call("Read", { file_path })), file_path).toMatch(/is outside the session's folder/);
    }
    expect(reason(await call("Read", { file_path: "~other/x" }))).toMatch(/names a home folder/);
    for (const path of ["/etc", "~", "link", ".."]) expect(reason(await call("Grep", { pattern: "x", path })), path).toMatch(/is outside the session's folder/);
    // A tool that trims its path would read the file after the space.
    expect(reason(await call("Read", { file_path: " /etc/hosts" }))).toMatch(/start or end with a space/);
  });

  it("refuses a credential path inside the session's folder, also through a symlink", async () => {
    for (const file_path of [join(root, ".ssh", "id_rsa"), ".ssh/id_rsa", "key"]) expect(reason(await call("Read", { file_path })), file_path).toMatch(/never read or copy credentials/);
    expect(reason(await call("Glob", { pattern: ".ssh/*" }))).toMatch(/never read or copy credentials/);
  });

  it("refuses a Glob pattern that can leave the session's folder", async () => {
    const outside = ["/etc/*", "/etc/hosts", "/*", "link/*", `${root}/link/*`, `${root}*/**`, `${root}?other/*`];
    for (const pattern of outside) expect(reason(await call("Glob", { pattern })), pattern).toMatch(/is outside the session's folder/);
    expect(reason(await call("Glob", { path: "sub", pattern: "link/*" }))).toMatch(/is outside the session's folder/);
    expect(reason(await call("Glob", { path: "/etc", pattern: "*" }))).toMatch(/is outside the session's folder/);
    for (const pattern of ["../*", "~/*", "$HOME/*", "{..,x}/*", "lin\\k/*"]) expect(reason(await call("Glob", { pattern })), pattern).toMatch(/holds "\.\."/);
    for (const pattern of ["{/etc,x}/*", "{/etc"]) expect(reason(await call("Glob", { pattern })), pattern).toMatch(/inside braces/);
  });

  it("refuses input that does not say what the call reads", async () => {
    for (const stdin of ["", "not json", "[]", "null", '"x"', "{}"]) expect(reason(await raw(stdin)), stdin).toMatch(/cannot be checked/);
    expect(reason(await call("Bash", { command: "ls" }))).toMatch(/only Read, Grep and Glob/);
    for (const input of [{}, { file_path: 5 }, null]) expect(reason(await call("Read", input))).toMatch(/needs a file_path/);
    expect(reason(await call("Glob", {}))).toMatch(/needs a pattern/);
    for (const path of [5, null]) {
      expect(reason(await call("Grep", { pattern: "x", path }))).toMatch(/path is not text/);
      expect(reason(await call("Glob", { pattern: "*", path }))).toMatch(/path is not text/);
    }
  });

  it("refuses every read when it cannot check it", async () => {
    const read = { file_path: join(root, "x.md") };
    for (const env of [{ HOME: home }, { HOME: home, KLYRO_ROOT: "" }, { HOME: home, KLYRO_ROOT: "work" }]) expect(reason(await call("Read", read, env as Record<string, string>))).toMatch(/KLYRO_ROOT/);
    expect(reason(await call("Read", read, { HOME: home, KLYRO_ROOT: join(base, "gone") }))).toMatch(/could not be checked/);
    expect(reason(await call("Read", { file_path: "loop" }))).toMatch(/could not be checked.*ELOOP/);
    const failing = (code: string) => async (path: string) => {
      if (path === root) return realpath(path);
      throw Object.assign(new Error(code), { code });
    };
    expect(reason(await call("Read", read, undefined, failing("EACCES")))).toMatch(/could not be checked \(EACCES\)/);
    expect(reason(await call("Read", read, undefined, async () => { throw new TypeError("unexpected"); }))).toMatch(/could not be checked \(unexpected\)/);
  });

  // Root reads every folder, so the injected EACCES above covers a run as root.
  it.skipIf(process.getuid?.() === 0)("refuses a read under a folder it cannot open", async () => {
    const closed = join(root, "closed");
    await mkdir(join(closed, "in"), { recursive: true });
    await chmod(closed, 0o000);
    try {
      expect(reason(await call("Read", { file_path: join(closed, "in", "f") }))).toMatch(/could not be checked.*EACCES/);
    } finally {
      await chmod(closed, 0o700);
    }
  });

  it("exits 2 when the hook itself fails, which blocks the call; guard-file still exits 1", async () => {
    const run = async (hook: string) => {
      // Standard input opened only for writing: reading it fails outside runGuardHook.
      const stdin = openSync(join(base, "write-only"), "w");
      try {
        const child = spawn(process.execPath, ["--import", join(ROOT, "test", "ts-loader.mjs"), join(ROOT, "src", "bin.ts"), "hook", hook], { stdio: [stdin, "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: home, KLYRO_ROOT: root } });
        let stderr = "";
        child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
        const code = await new Promise((done) => child.on("close", done));
        return { code, stderr };
      } finally {
        closeSync(stdin);
      }
    };
    const [helper, file] = await Promise.all([run("guard-helper"), run("guard-file")]);
    expect(helper).toMatchObject({ code: 2, stderr: expect.stringContaining("EBADF") });
    expect(file).toMatchObject({ code: 1, stderr: expect.stringContaining("EBADF") });
  });
});

describe("the helper plugin", () => {
  const files = async (dir: string) => (await readdir(dir, { recursive: true })).sort();

  it("holds the guard-helper hook and nothing else, and is reused", async () => {
    const stateDir = await tempDir();
    const dir = await buildHelperPlugin({ stateDir, bin: "/opt/k $x/dist/bin.js", node: "/opt/node" });
    expect(dirname(dir)).toBe(rolePluginRoot(stateDir));
    expect(basename(dir)).toMatch(/^helper-[0-9a-f]{20}$/);
    expect(await files(dir)).toEqual([".claude-plugin", ".claude-plugin/plugin.json", ".klyro-generated", "hooks", "hooks/hooks.json"]);
    expect(JSON.parse(await readFile(join(dir, "hooks", "hooks.json"), "utf8"))).toEqual({
      hooks: { PreToolUse: [{ matcher: "Read|Grep|Glob", hooks: [{ type: "command", command: '"/opt/node" "/opt/k \\$x/dist/bin.js" hook guard-helper', timeout: 30 }] }] },
    });
    const { ino } = await stat(dir);
    expect(await buildHelperPlugin({ stateDir, bin: "/opt/k $x/dist/bin.js", node: "/opt/node" })).toBe(dir);
    expect((await stat(dir)).ino).toBe(ino);
    // Another CLI or Node changes the hook's text, and so the folder.
    expect(await buildHelperPlugin({ stateDir, bin: "/b", node: "/opt/node" })).not.toBe(dir);
    expect(await buildHelperPlugin({ stateDir, bin: "/opt/k $x/dist/bin.js", node: "/n" })).not.toBe(dir);
    expect(await readdir(rolePluginRoot(stateDir))).toHaveLength(3);
  });

  it("builds again over a folder whose hook is missing or changed", async () => {
    const stateDir = await tempDir();
    const input = { stateDir, bin: "/b", node: "/n" };
    const hooks = join(await buildHelperPlugin(input), "hooks", "hooks.json");
    const text = await readFile(hooks, "utf8");
    await writeFile(hooks, "{}");
    await buildHelperPlugin(input);
    expect(await readFile(hooks, "utf8")).toBe(text);
  });

  it("refuses a CLI or Node without an absolute path", async () => {
    const stateDir = await tempDir();
    await expect(buildHelperPlugin({ stateDir, bin: "bin.js", node: "/n" })).rejects.toThrow(/absolute path, not bin\.js/);
    await expect(buildHelperPlugin({ stateDir, bin: "/b", node: "node" })).rejects.toThrow(/absolute path, not node/);
  });

  it("stays when a session start prunes the generated role plugins", async () => {
    const stateDir = await tempDir();
    const dir = await buildHelperPlugin({ stateDir, bin: "/b", node: "/n" });
    const old = join(rolePluginRoot(stateDir), "0123456789abcdef0123");
    await mkdir(old);
    const agents = [{ name: "klyro-fixture-helper", file: "klyro-fixture-helper.md", text: "" }];
    await buildRolePlugin({ pluginDir: join(ROOT, "test", "fixtures", "role-plugin-261"), stateDir, bin: "/b", agents, overrides: new Map([["klyro-fixture-helper", { additions: "More." }]]), leaveOut: [], inUse: [] });
    expect((await stat(dir)).isDirectory()).toBe(true);
    await expect(stat(old)).rejects.toThrow(/ENOENT/);
  });
});

describe("claudeRunHelper", () => {
  const signal = new AbortController().signal;
  const input: HelperInput = { command: "/opt/claude-second", system: "You review.", prompt: "--review this", model: "opus", tools: ["Read", "Grep", "Glob"], settingsFile: "/s/settings.json", pluginDir: "/p", cwd: "/w", env: { A: "secret" }, timeoutMs: 5, signal };
  const stub = (result: Partial<RunResult>) => {
    const calls: { program: string; args: readonly string[]; options: RunOptions | undefined }[] = [];
    const run: Runner = async (program, args, options) => {
      calls.push({ program, args, options });
      return { code: 0, stdout: "", stderr: "", ...result };
    };
    return { run, calls };
  };
  const head = ["-p", "--permission-mode", "dontAsk", "--tools", "Read,Grep,Glob", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--setting-sources", "", "--settings", "/s/settings.json", "--plugin-dir", "/p"];

  it("gives the helper its tools, one settings source and the prompt on stdin only", async () => {
    const { run, calls } = stub({ stdout: " reply\n" });
    expect(await claudeRunHelper(run, input)).toEqual({ ok: true, reply: " reply\n" });
    expect(calls).toEqual([
      { program: "/opt/claude-second", args: [...head, "--model", "opus", "--append-system-prompt", "You review."], options: { cwd: "/w", env: { A: "secret" }, timeoutMs: 5, signal, input: "--review this" } },
    ]);
  });

  it("passes no --model without one", async () => {
    const { run, calls } = stub({});
    await claudeRunHelper(run, { ...input, model: null });
    expect(calls[0]?.args).toEqual([...head, "--append-system-prompt", "You review."]);
  });

  it("names the command, the exit code and stderr's last line when the run fails", async () => {
    expect(await claudeRunHelper(stub({ code: 7, stderr: "first\nlast\n" }).run, input)).toEqual({ ok: false, error: "/opt/claude-second exited 7: last" });
  });
});

describe("withoutFrontmatter", () => {
  it("removes only the leading block with its lines", () => {
    expect(withoutFrontmatter("---\nname: a\n---\nBody\n---\nmore\n")).toBe("Body\n---\nmore\n");
    expect(withoutFrontmatter("Body\n---\nx\n---\n")).toBe("Body\n---\nx\n---\n");
  });
});
