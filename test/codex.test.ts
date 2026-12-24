import { lstat, mkdir, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import type { Runner } from "../src/exec.js";
import { codexProbe, MIN_CODEX_VERSION } from "../src/runtimes/codex/cli.js";
import { CODEX_HOOKS } from "../src/runtimes/codex/hooks.js";
import { probeSandbox, profileArgs, profileName, readOnlyProfile } from "../src/runtimes/codex/sandbox.js";
import { NO_PLACE_TO_CHECK } from "../src/runtimes/codex/session-readiness.js";
import { resolveRuntime, type RuntimeDeps } from "../src/runtimes/index.js";
import { tempDir, tempPaths } from "./helpers.js";

it("keeps Claude as the default and rejects unknown runtime values", () => {
  expect(parseConfig({}).defaultRuntime).toBe("claude-code");
  expect(() => parseConfig({ sessions: { runtime: "other" } })).toThrow();
});
const codex = (deps: RuntimeDeps = {}) => resolveRuntime(parseConfig({ runtimes: { cx: { kind: "codex" } } }), "cx", deps);

it("has what a session needs but pre-tool-hook, without which no session role runs on it", async () => {
  const runtime = codex();
  expect([...runtime.capabilities]).toEqual(["file-deny-rules", "os-sandbox", "resume", "tool-limits", "helper-confinement", "transcripts-with-usage"]);
  // Its hooks are read, but none is registered, so no session runs on them.
  expect(runtime.hooks).toBe(CODEX_HOOKS);
  const policy = { role: "worker", autoCompactPercent: null, remoteControl: "owner", ownMcpAddresses: [], sandbox: null, rules: [] } as const;
  expect(runtime.security.render(policy)).toEqual(policy);
  // It loads no plugin, and does not even ask what one would hold.
  const unasked = () => expect.fail("the delivery read its input");
  expect(await runtime.delivery.plan(unasked)).toEqual({ pluginDir: null, generated: false });
  expect(await runtime.delivery.prepare(unasked, { inUse: [], now: 0 })).toEqual({ pluginDir: null });
  // The session-start hook prints the playbook, and the Roles page the same appendix.
  expect(runtime.delivery).toMatchObject({ rulesAppendix: "codex.md", playbookInText: true });
  // Its session files are read, though Klyro starts none.
  expect(runtime.transcripts?.({}, "/klyro-test/home").location).toBe("/klyro-test/home/.local/state/klyro/codex-home/sessions");
});

it("tries its sandbox under the state folder it was given, and starts no Codex when that is in a temp folder", async () => {
  const run = vi.fn<Runner>();
  // The test's own folder is in `tmpdir()`, so the check goes no further, and never to the owner's state folder.
  expect(await codex({ stateDir: await tempDir() }).security.sandboxReadiness("darwin", run)).toEqual({ ok: false, detail: NO_PLACE_TO_CHECK });
  expect(run).not.toHaveBeenCalled();
});

/** Whether the capability gate would let a session start that no permission profile holds. */
function startsUnheld(runtime: Pick<ReturnType<typeof codex>, "capabilities" | "launchArgs">): boolean {
  if (!runtime.capabilities.has("pre-tool-hook")) return false;
  const launch = { name: "klyro-worker-test", settingsFile: "/data/settings", pluginDir: null, model: null, effort: null, appendSystemPrompt: null };
  try {
    return !runtime.launchArgs(launch).includes("--profile");
  } catch {
    return true;
  }
}

it("does not declare pre-tool-hook before a launch passes the profile that holds the file rules", () => {
  const runtime = codex();
  expect(startsUnheld(runtime)).toBe(false);
  // What the check is for: `file-deny-rules` is declared, so `pre-tool-hook` alone would open the gate.
  const opened = { capabilities: new Set([...runtime.capabilities, "pre-tool-hook" as const]), launchArgs: runtime.launchArgs };
  expect(startsUnheld(opened)).toBe(false);
  expect(startsUnheld({ ...opened, launchArgs: () => expect.fail("no launch") })).toBe(true);
  expect(startsUnheld({ ...opened, launchArgs: () => ["codex"] })).toBe(true);
  expect(startsUnheld({ ...opened, launchArgs: () => ["codex", "--profile", "klyro-0"] })).toBe(false);
});

it("gives the blind pick nothing that reads files, runs commands, reaches the network or starts agents", async () => {
  let seen: { args: readonly string[]; env: unknown; files: string[]; cwd: string } | undefined;
  await codex().ask(async (_, args, options) => {
    seen = { args, env: options!.env, files: await readdir(options!.cwd!), cwd: options!.cwd! };
    return { code: 1, stdout: "", stderr: "" };
  }, { prompt: "question", model: "gpt-x", env: { PATH: "/bin", HOME: "/klyro-test/home", CODEX_EXEC_SERVER_URL: "ws://elsewhere" }, timeoutMs: 2000 });
  const { args, env, files, cwd } = seen!;
  const after = (flag: string) => args.flatMap((arg, i) => (args[i - 1] === flag ? [arg] : []));
  expect(after("--disable").sort()).toEqual([
    "apps", "goals", "hooks", "image_generation", "memories", "multi_agent", "multi_agent_v2", "plugins", "shell_tool", "tool_suggest", "unified_exec", "view_image",
  ]);
  expect(after("-c")[0]).toMatch(/^default_permissions="klyro-[0-9a-f]{16}"$/);
  expect(after("-c")[1]).toContain('extends=":read-only"');
  expect(after("-c").slice(2).sort()).toEqual([
    "agents.enabled=false", "project_doc_max_bytes=0", "skills.include_instructions=false", "tools.experimental_request_user_input.enabled=false", 'web_search="disabled"',
  ]);
  expect(args.slice(0, 5)).toEqual(["exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--json"]);
  expect(args.slice(-3)).toEqual(["--model", "gpt-x", "-"]);
  expect(after("-c")[1]).toContain('"/klyro-test/home/.codex/auth.json"="deny"');
  expect(after("-c")[1]).toContain('"/klyro-test/home/.config/klyro"="deny"');
  expect(env).toEqual({ PATH: "/bin", HOME: "/klyro-test/home", CODEX_EXEC_SERVER_URL: "none" });
  expect(files).toEqual([]);
  await expect(lstat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
});

it("uses a separate read-only one-shot process and rejects any tool activity", async () => {
  const runtime = resolveRuntime(parseConfig({ runtimes: { cx: { kind: "codex" } } }), "cx");
  const ask = (tool: boolean, variant = "") => runtime.ask(async (_, args, opts) => {
    expect(args).toContain("--ephemeral");
    expect(args.join(" ")).toContain('extends=":read-only"');
    expect(args.join(" ")).toContain('.codex/auth.json"="deny"');
    expect(args.join(" ")).toContain('"/custom-klyro-state/decisions"="deny"');
    expect(opts?.input).toBe("question");
    const events = [{ type: "thread.started" }, { type: "turn.started" },
      ...(tool ? [{ type: "item.started", item: { type: "command_execution" } }] : []),
      { type: "item.completed", item: { type: "agent_message", phase: "final_answer", text: variant === "empty" ? " " : "answer" } },
      { type: "turn.completed" }];
    if (variant === "invalid") events.splice(2, 0, { type: "item.completed", item: { type: "agent_message", phase: "invalid", text: "" } });
    if (variant === "missing") events.splice(1, 1);
    if (variant === "multiple") events.push({ type: "turn.completed" });
    return { code: 0, stdout: events.map(e => JSON.stringify(e)).join("\n"), stderr: "" };
  }, { prompt: "question", model: null, env: { HOME: "/klyro-test/home", KLYRO_STATE_DIR: "/custom-klyro-state" }, timeoutMs: 2000 });
  expect(await ask(false)).toEqual({ ok: true, reply: "answer" });
  expect(await ask(true)).toMatchObject({ ok: false });
  for (const variant of ["missing", "multiple", "empty", "invalid"]) expect(await ask(false, variant)).toMatchObject({ ok: false });
});

describe("the one-shot answer", () => {
  const started = [{ type: "thread.started" }, { type: "turn.started" }];
  const completed = { type: "turn.completed" };
  const item = (type: string, rest: object = {}) => ({ type: "item.completed", item: { type, ...rest } });
  const message = (text: string, phase?: string) => item("agent_message", { text, ...(phase === undefined ? {} : { phase }) });
  const ask = (events: readonly object[], result: { code?: number; stderr?: string } = {}) => {
    const runtime = resolveRuntime(parseConfig({ runtimes: { cx: { kind: "codex" } } }), "cx");
    const stdout = events.map((event) => JSON.stringify(event) + "\n").join("");
    return runtime.ask(async () => ({ code: 0, stderr: "", ...result, stdout }), { prompt: "question", model: null, env: { HOME: "/klyro-test/home" }, timeoutMs: 2000 });
  };
  const refused = { ok: false, error: "Incomplete Codex reply or unexpected tool activity" };

  it("takes one message without a phase, as Codex before 0.176.0 prints it", async () => {
    expect(await ask([...started, item("reasoning", { text: "hm" }), message("answer"), completed])).toEqual({ ok: true, reply: "answer" });
    expect(await ask([...started, message("looking", "commentary"), message("answer"), completed])).toEqual({ ok: true, reply: "answer" });
  });

  it("takes the message marked final over one without a phase", async () => {
    expect(await ask([...started, message("looking"), message("answer", "final_answer"), completed])).toEqual({ ok: true, reply: "answer" });
  });

  it("refuses two messages without a phase, only commentary, and an answer that is not last", async () => {
    expect(await ask([...started, message("one"), message("two"), completed])).toEqual(refused);
    expect(await ask([...started, message("looking", "commentary"), completed])).toEqual(refused);
    expect(await ask([...started, message("answer"), item("reasoning", { text: "hm" }), completed])).toEqual(refused);
  });

  it("ignores a warning, a deprecation, a reroute and a retried request, wherever they come", async () => {
    const warning = item("error", { message: "model rerouted" });
    const retried = { type: "error", message: "stream disconnected, retrying" };
    const events = [warning, started[0]!, warning, started[1]!, warning, retried, message("answer", "final_answer"), warning, completed, warning];
    expect(await ask(events)).toEqual({ ok: true, reply: "answer" });
  });

  it.each(["command_execution", "file_change", "tool_call", "mcp_tool_call", "collab_tool_call", "web_search", "todo_list"])("refuses a turn with %s, also beside a warning", async (tool) => {
    expect(await ask([...started, item("error", { message: "w" }), item(tool), message("answer", "final_answer"), completed])).toEqual(refused);
  });

  it("refuses a turn that failed, and one that only reported an error", async () => {
    expect(await ask([...started, message("answer"), { type: "turn.failed", error: { message: "x" } }])).toEqual(refused);
    expect(await ask([...started, { type: "error", message: "x" }, completed])).toEqual(refused);
  });

  it("names the exit code and the last line of stderr", async () => {
    expect(await ask([], { code: 2, stderr: "first\nunexpected argument\n" })).toEqual({ ok: false, error: "codex exited 2: unexpected argument" });
  });
});

it("gives an error, and does not start Codex, when CODEX_HOME cannot be denied", async () => {
  let started = false;
  const run = async () => { started = true; return { code: 0, stdout: "", stderr: "" }; };
  const answer = await codex().ask(run, { prompt: "question", model: null, env: { CODEX_HOME: "relative" }, timeoutMs: 2000 });
  expect(answer).toEqual({ ok: false, error: "codex was not started: CODEX_HOME is a relative path" });
  expect(started).toBe(false);
});

it("denies a path by both its configured and its resolved name, and refuses one Codex has no form for", async () => {
  const base = await tempDir();
  const secret = join(base, "private");
  const alias = join(base, "alias");
  await mkdir(secret);
  await symlink(secret, alias, "dir");
  const profile = readOnlyProfile([join(alias, "not-there-yet")]);
  expect(profile).toEqual({ [join(alias, "not-there-yet")]: "deny", [join(await realpath(secret), "not-there-yet")]: "deny" });
  for (const path of ["relative", "/", "/repos/*/config", "/a/../b", "/a\nb"]) expect(() => readOnlyProfile([path]), path).toThrow(/Unsupported/);
  expect(profileArgs({ name: "klyro-0", extends: ":read-only", filesystem: readOnlyProfile(["/klyro-test/private"]) })).toEqual([
    "-c", 'default_permissions="klyro-0"', "-c", 'permissions.klyro-0={extends=":read-only",filesystem={"/klyro-test/private"="deny"},network={enabled=false}}',
  ]);
});

it("never marks the native probe ready for a fake success marker without file evidence", async () => {
  const claims = async (_: string, __: readonly string[], options?: { cwd?: string }) => {
    await writeFile(join(options!.cwd!, "output"), "written");
    return { code: 0, stdout: "KLYRO_READ_ONLY_OK", stderr: "" };
  };
  expect((await probeSandbox("codex", claims, { HOME: await tempDir() }, await tempPaths())).ok).toBe(false);
});

it("reports parsed readiness without returning account details or inferring sign-in from exit alone", async () => {
  const probe = (message: string) => codexProbe("codex", async (_, args) => ({
    code: 0, stdout: args[0] === "--version" ? "codex-cli 0.177.4" : "", stderr: args[0] === "login" ? message : "",
  }));
  expect(await probe("Logged in using ChatGPT alice@example.org")).toEqual({
    installed: true, version: "0.177.4", versionOk: true, requirement: `${MIN_CODEX_VERSION} or newer`, signedIn: true,
  });
  expect((await probe("unrecognized")).signedIn).toBeNull();
  expect((await probe("Not logged in")).signedIn).toBe(false);
});

it("calls a CLI below the minimum version too old, comparing numbers, not text", async () => {
  const versionOk = async (version: string) => (await codexProbe("codex", async (_, args) => ({ code: 0, stdout: args[0] === "--version" ? `codex-cli ${version}` : "Logged in", stderr: "" }))).versionOk;
  const [major, minor] = MIN_CODEX_VERSION.split(".").map(Number) as [number, number];
  expect(await versionOk(MIN_CODEX_VERSION)).toBe(true);
  expect(await versionOk(`${major + 1}.0.0`)).toBe(true);
  expect(await versionOk(`${major}.${minor - 1}.9`)).toBe(false);
  expect(await versionOk(`${major}.99.0`)).toBe(false);
  expect(await versionOk("unknown")).toBeNull();
});

it("reads a prerelease's version, and takes one of the minimum itself as too old", async () => {
  const probe = (version: string) => codexProbe("codex", async (_, args) => ({ code: 0, stdout: args[0] === "--version" ? `codex-cli ${version}\n` : "Logged in", stderr: "" }));
  expect(await probe("0.180.0-alpha.5")).toMatchObject({ version: "0.180.0-alpha.5", versionOk: true });
  expect(await probe(`${MIN_CODEX_VERSION}-alpha.1`)).toMatchObject({ version: `${MIN_CODEX_VERSION}-alpha.1`, versionOk: false });
  expect(await probe("0.180.0 extra")).toMatchObject({ version: null, versionOk: null });
});

it("names the profile anew for each ask, the same in both options", async () => {
  const names: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    await codex().ask(async (_, args) => {
      const [, name = ""] = /^default_permissions="(klyro-[0-9a-f]{16})"$/.exec(args[args.indexOf("-c") + 1] ?? "") ?? [];
      expect(args.some((arg) => arg.startsWith(`permissions.${name}={`))).toBe(true);
      names.push(name);
      return { code: 1, stdout: "", stderr: "" };
    }, { prompt: "q", model: null, env: { HOME: "/klyro-test/home" }, timeoutMs: 1 });
  }
  expect(new Set(names).size).toBe(2);
  expect(profileName()).toMatch(/^klyro-[0-9a-f]{16}$/);
});
