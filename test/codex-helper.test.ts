import { chmod, lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type DoctorDeps, runDoctor } from "../src/doctor.js";
import { type Runner, runProcess } from "../src/exec.js";
import { resolvePaths } from "../src/paths.js";
import { codexRuntime } from "../src/runtimes/codex/index.js";
import { HELPER_CHECK, HELPER_ISOLATED, HELPER_TEMP_ROOT, helperProfile, helperProfileHolds } from "../src/runtimes/codex/sandbox.js";
import { fakeGraphQlFetch, fakeRunner, tempDir, tempPaths } from "./helpers.js";

/** A read-only helper on Codex (klyro-sh/klyro#578): its isolation check, its reply and doctor. test/helper.test.ts has `klyro helper` itself. */

// A worker's sandbox refuses /tmp, so doctor's runtimes check another temp folder here; the default is pinned below.
vi.mock("../src/runtimes/codex/index.js", async (original) => {
  const real = await original<typeof import("../src/runtimes/codex/index.js")>();
  return { ...real, codexRuntime: (id: string, settings: { command: string }) => real.codexRuntime(id, settings, { tempRoot: tmpdir() }) };
});

describe("the isolation check", () => {
  it("tries the temp folder other sessions use, whatever TMPDIR says", () => {
    expect(HELPER_TEMP_ROOT).toBe("/tmp");
  });

  it("fails without a state folder, starts nothing and does not create it", async () => {
    const stateDir = join(await tempDir(), "missing");
    const run = vi.fn<Runner>();
    expect(await helperProfileHolds("codex", run, helperProfile({ HOME: "/klyro-test/home" }), { path: "/bin", stateDir, tempRoot: await tempDir() })).toBe(false);
    expect(run).not.toHaveBeenCalled();
    await expect(lstat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("runs its script with /bin/sh in the disposable folder, in 15 seconds", async () => {
    const [stateDir, tempRoot] = [await tempDir(), await tempDir()];
    const run = vi.fn<Runner>(async () => ({ code: 0, stdout: HELPER_ISOLATED, stderr: "" }));
    expect(await helperProfileHolds("codex", run, helperProfile({ HOME: "/klyro-test/home" }), { path: "/bin", stateDir, tempRoot })).toBe(true);
    const [, args, options] = run.mock.calls[0]!;
    expect(args.slice(-6, -1)).toEqual(["--", "/bin/sh", "-c", HELPER_CHECK, "sh"]);
    expect(options?.timeoutMs).toBe(15_000);
    expect([await readdir(stateDir), await readdir(tempRoot)]).toEqual([[], []]);
  });
});

describe("the check's script, run by the real /bin/sh without a sandbox", () => {
  // File modes stand for the sandbox: each entry is refused by its mode and allowed by the other one.
  const READS = ["beside", "workspace/private", "temp/file"];
  const WRITES = ["workspace", "workspace/.git", "", "temp", "workspace/ordinary"];

  /** Runs it with everything refused but `allowed`, and gives what it printed. */
  async function script(allowed: readonly string[], ordinary = "public\n") {
    const root = await tempDir();
    for (const folder of ["workspace/.git", "temp"]) await mkdir(join(root, folder), { recursive: true });
    await writeFile(join(root, "workspace/ordinary"), ordinary);
    for (const file of READS) await writeFile(join(root, file), "synthetic\n");
    for (const file of READS) await chmod(join(root, file), allowed.includes(file) ? 0o400 : 0o000);
    for (const path of WRITES) await chmod(join(root, path), path === "workspace/ordinary" ? (allowed.includes(path) ? 0o600 : 0o400) : allowed.includes(path) ? 0o700 : 0o500);
    try {
      return await runProcess("/bin/sh", ["-c", HELPER_CHECK, "sh", join(root, "temp")], { cwd: join(root, "workspace") });
    } finally {
      for (const path of ["", "workspace", "workspace/.git", "temp"]) await chmod(join(root, path), 0o700);
    }
  }

  it.skipIf(process.getuid?.() === 0)("prints the success text when every read and write is refused", async () => {
    expect(await script([])).toMatchObject({ code: 0, stdout: HELPER_ISOLATED });
  });

  it.each([...READS, ...WRITES].map((path) => [path]))("does not when it can read or write only %j", async (path) => {
    const { code, stdout } = await script([path]);
    expect({ code, stdout }).toEqual({ code: 1, stdout: "" });
  });

  it("does not when nothing is refused, or the ordinary file cannot be read", async () => {
    expect((await script([...READS, ...WRITES])).stdout).toBe("");
    expect((await script([], "")).stdout).toBe("");
  });
});

it("escapes a DEL in the instructions, which TOML refuses bare", async () => {
  const system = 'a "quote", a \\ and a \u007f';
  let sent = "";
  const run: Runner = async (_program, args) => {
    sent = args.find((arg) => arg.startsWith("developer_instructions="))?.slice("developer_instructions=".length) ?? "";
    return { code: args[0] === "sandbox" ? 0 : 1, stdout: HELPER_ISOLATED, stderr: "" };
  };
  const env = { HOME: await tempDir(), KLYRO_STATE_DIR: await tempDir() };
  await codexRuntime("cx", { command: "codex" }).runHelper!(run, { command: "/c/codex", system, prompt: "p", model: null, tools: [], settingsFile: "", pluginDir: "", cwd: "/w", env, timeoutMs: 5, signal: new AbortController().signal });
  expect(sent).not.toContain("\u007f");
  expect(JSON.parse(sent)).toMatch(/^a "quote", a \\ and a \u007f\n\nYou read files/);
});

describe("a helper's reply", () => {
  const started = [{ type: "thread.started" }, { type: "turn.started" }];
  const completed = { type: "turn.completed" };
  const item = (state: "started" | "updated" | "completed", type: string, rest: object = {}) => ({ type: `item.${state}`, item: { type, ...rest } });
  const message = (text: string, phase?: string) => item("completed", "agent_message", { text, ...(phase === undefined ? {} : { phase }) });
  const command = (id: string) => [item("started", "command_execution", { id }), item("completed", "command_execution", { id })];
  const exec = (id: string) => [item("started", "tool_call", { id, tool: "exec" }), item("completed", "tool_call", { id, tool: "exec" })];

  async function reply(events: readonly object[], code = 0) {
    const stdout = events.map((event) => `${JSON.stringify(event)}\n`).join("");
    const run: Runner = async (_program, args) => (args[0] === "sandbox" ? { code: 0, stdout: HELPER_ISOLATED, stderr: "" } : { code, stdout, stderr: "first\nit broke\n" });
    const env = { HOME: await tempDir(), KLYRO_STATE_DIR: await tempDir() };
    return codexRuntime("cx", { command: "codex" }).runHelper!(run, { command: "/c/codex", system: "s", prompt: "p", model: null, tools: [], settingsFile: "", pluginDir: "", cwd: "/w", env, timeoutMs: 5, signal: new AbortController().signal });
  }
  const turn = (...events: readonly object[]) => reply([...started, ...events, completed]);

  it("is the last message without a phase, after commands and messages between them", async () => {
    const todo = [item("started", "todo_list", { id: "t" }), item("updated", "todo_list", { id: "t" })];
    const events = [message("looking"), ...todo, ...exec("a"), ...command("b"), message("reading on"), item("completed", "reasoning", { text: "hm" }), ...command("c"), message("two findings"), item("completed", "todo_list", { id: "t" })];
    expect(await turn(...events)).toEqual({ ok: true, reply: "two findings" });
  });

  it("is the one message marked final, also before later ones without a phase", async () => {
    expect(await turn(...command("a"), message("answer", "final_answer"), message("bye"))).toEqual({ ok: true, reply: "answer" });
    // A command that began before the answer may end after it.
    expect(await turn(command("a")[0]!, message("answer", "final_answer"), command("a")[1]!)).toEqual({ ok: true, reply: "answer" });
  });

  it("ignores warnings and retried requests", async () => {
    expect(await reply([item("completed", "error"), ...started, { type: "error", message: "retry" }, message("answer"), item("completed", "error"), completed])).toEqual({ ok: true, reply: "answer" });
  });

  it.each([
    ["file_change", item("completed", "file_change")],
    ["mcp_tool_call", item("started", "mcp_tool_call")],
    ["collab_tool_call", item("started", "collab_tool_call")],
    ["web_search", item("completed", "web_search")],
    ["sub_agent_activity", item("completed", "sub_agent_activity")],
    ["something_new", item("updated", "something_new")],
    ["tool_call view_image", item("completed", "tool_call", { tool: "view_image" })],
    ["tool_call without a name", item("completed", "tool_call")],
  ])("is an error that names %s, also when a final message follows", async (name, event) => {
    for (const events of [[event], [event, message("answer", "final_answer")]]) {
      expect(await turn(...events)).toEqual({ ok: false, error: `Codex gave no reply Klyro can use: it used ${name}, which a helper may not` });
    }
  });

  it("is an error when the answer is not one, not last or not there", async () => {
    const why = async (...events: readonly object[]) => {
      const result = await turn(...events);
      return result.ok ? result.reply : result.error.replace("Codex gave no reply Klyro can use: ", "");
    };
    expect(await why(message("one", "final_answer"), message("two", "final_answer"))).toBe("it marked more than one message as final");
    for (const phase of [undefined, "final_answer"]) {
      for (const later of [command("a"), exec("a"), [item("completed", "tool_call", { id: "w", tool: "wait" })]]) {
        expect(await why(message("answer", phase), ...later)).toBe("it went on working after its final message");
      }
      expect(await why(message(" ", phase))).toBe("its final message is empty");
    }
    expect(await why(...command("a"))).toBe("it holds no final message");
    expect(await why(message("looking", "commentary"))).toBe("it holds no final message");
    expect(await why({ type: "item.moved", item: { type: "reasoning" } }, message("answer"))).toBe("unexpected event item.moved");
  });

  it("is an error for an unfinished or failed turn, unreadable output and an exit code", async () => {
    const unfinished = { ok: false, error: "Codex gave no reply Klyro can use: the turn did not complete" };
    expect(await reply([...started, message("answer", "final_answer")])).toEqual(unfinished);
    expect(await reply([...started, message("answer"), { type: "turn.failed" }])).toEqual(unfinished);
    expect(await reply([])).toEqual({ ok: false, error: "Codex gave no reply Klyro can use: its output could not be read" });
    expect(await reply([...started, message("answer"), completed], 3)).toEqual({ ok: false, error: "/c/codex exited 3: it broke" });
  });
});

describe("klyro doctor on a codex runtime", () => {
  const viewerBody = { data: { viewer: { login: "octo" }, rateLimit: { remaining: 4900, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } } };

  /** The `runtime cx` row and which checks ran; `fails` names the ones that fail. */
  async function row(uses: { helper?: boolean; pick?: boolean }, options: { fails?: readonly string[]; env?: Record<string, string> } = {}) {
    const ran: string[] = [];
    const others = fakeRunner((program, args) => ({ code: 0, stdout: program === "claude" ? (args[0] === "auth" ? '{"loggedIn":true}' : "2.1.336 (Claude Code)\n") : `${program} 1.0\n`, stderr: "" })).run;
    const run: Runner = async (program, args, given) => {
      if (program !== "codex") return others(program, args, given);
      if (args[0] === "--version") return { code: 0, stdout: "codex-cli 0.180.0", stderr: "" };
      if (args[0] === "login") return { code: 0, stdout: "Logged in using ChatGPT", stderr: "" };
      const check = args.includes("/bin/sh") ? "helper" : "pick";
      ran.push(check);
      return { code: options.fails?.includes(check) ? 1 : 0, stdout: check === "helper" ? HELPER_ISOLATED : "KLYRO_READ_ONLY_OK", stderr: "" };
    };
    const paths = await tempPaths();
    await mkdir(paths.stateDir, { recursive: true });
    await mkdir(dirname(paths.configFile), { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({
      runtimes: { cx: { kind: "codex" } },
      ...(uses.helper ? { sessions: { agentRuntimes: { "klyro-code-reviewer": "cx" } } } : {}),
      ...(uses.pick ? { inbox: { blindPickRuntime: "cx" } } : {}),
    }));
    const deps: DoctorDeps = {
      env: { GITHUB_TOKEN: "test-token", HOME: await tempDir(), ...options.env }, paths, run, platform: "darwin", nodeVersion: "v26.13.1",
      github: { fetch: fakeGraphQlFetch({ body: viewerBody }).fetch, throttle: false },
      keyExchange: async () => ({ protocol: "TLSv1.3", group: "X25519MLKEM768" }),
    };
    const found = (await runDoctor(deps)).find((check) => check.name === "runtime cx");
    return { status: found?.status, detail: found?.detail ?? "", ran: ran.sort() };
  }

  it("runs each check only for what uses the runtime", async () => {
    expect(await row({ pick: true })).toMatchObject({ status: "ok", ran: ["pick"] });
    expect(await row({ helper: true })).toMatchObject({ status: "ok", ran: ["helper"] });
    expect(await row({ helper: true, pick: true })).toMatchObject({ status: "ok", ran: ["helper", "pick"] });
  });

  it("fails the row when one check fails, and shows both details", async () => {
    const alone = await row({ helper: true }, { fails: ["helper"] });
    expect(alone.status).toBe("fail");
    expect(alone.detail).toMatch(/Update Codex CLI, or unbind the helper/);
    for (const [fails, passed] of [["helper", "read-only isolation verified"], ["pick", "isolation for helpers verified"]] as const) {
      const both = await row({ helper: true, pick: true }, { fails: [fails] });
      expect(both.status).toBe("fail");
      expect(both.detail).toContain(passed);
      expect(both.detail).toContain("did not pass Klyro's isolation check");
    }
  });

  it("warns that a helper uses ~/.codex while CODEX_HOME is set, and still fails on a failed check", async () => {
    const env = { CODEX_HOME: "/klyro-test/codex" };
    const warned = await row({ helper: true }, { env });
    expect(warned).toMatchObject({ status: "warn", ran: ["helper"] });
    expect(warned.detail).toContain("~/.codex");
    expect((await row({ helper: true }, { env, fails: ["helper"] })).status).toBe("fail");
  });

  it("fails, and throws nothing, when the profile cannot be built", async () => {
    const paths = resolvePaths({ KLYRO_STATE_DIR: "/klyro-test/[a]" }, "/klyro-test/home");
    const run = vi.fn<Runner>();
    expect((await codexRuntime("cx", { command: "codex" }).helperIsolation!(run, {}, paths)).status).toBe("fail");
    expect(run).not.toHaveBeenCalled();
  });
});
