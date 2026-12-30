import { lstat, mkdir, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { createInbox } from "../src/context.js";
import type { Runner } from "../src/exec.js";
import { withRunFolder } from "../src/run-folder.js";
import { codexProbe, MIN_CODEX_VERSION } from "../src/runtimes/codex/cli.js";
import { CODEX_HOOKS } from "../src/runtimes/codex/hooks.js";
import { runOnLocalModel } from "../src/runtimes/codex/local-model.js";
import { HELPER_ISOLATED, probeSandbox, profileArgs, profileName, readOnlyProfile } from "../src/runtimes/codex/sandbox.js";
import { NO_PLACE_TO_CHECK } from "../src/runtimes/codex/session-readiness.js";
import { resolveRuntime, type RuntimeDeps } from "../src/runtimes/index.js";
import { sampleDecision } from "./decision-fixtures.js";
import { expectOnlyEmptyRun, tempDir, tempPaths } from "./helpers.js";

// A worker's sandbox refuses /tmp, so a helper's check uses another temp folder here.
vi.mock("../src/runtimes/codex/temp-root.js", () => ({ get HELPER_TEMP_ROOT() { return tmpdir(); } }));

// The state folder of a runtime that is given none.
beforeEach(async () => void vi.stubEnv("KLYRO_STATE_DIR", await tempDir()));
afterEach(() => void vi.unstubAllEnvs());

it("keeps Claude as the default and rejects unknown runtime values", () => {
  expect(parseConfig({}).defaultRuntime).toBe("claude-code");
  expect(() => parseConfig({ sessions: { runtime: "other" } })).toThrow();
});
const codex = (deps: RuntimeDeps = {}) => resolveRuntime(parseConfig({ runtimes: { cx: { kind: "codex" } } }), "cx", deps);

it("has what a worker's session needs, pre-tool-hook too", async () => {
  const runtime = codex();
  expect([...runtime.capabilities]).toEqual(["pre-tool-hook", "file-deny-rules", "os-sandbox", "resume", "tool-limits", "helper-confinement", "transcripts-with-usage"]);
  // The hooks a session's settings file registers.
  expect(runtime.hooks).toBe(CODEX_HOOKS);
  const policy = { role: "worker", autoCompactPercent: null, remoteControl: "owner", ownMcpAddresses: [], sandbox: null, rules: [] } as const;
  expect(runtime.security.render(policy)).toEqual(policy);
  // It loads no plugin, and does not even ask what one would hold.
  const unasked = () => expect.fail("the delivery read its input");
  expect(await runtime.delivery.plan(unasked)).toEqual({ pluginDir: null, generated: false });
  expect(await runtime.delivery.prepare(unasked, { inUse: [], now: 0 })).toEqual({ pluginDir: null });
  // The session-start hook prints the playbook, and the Roles page the same appendix.
  expect(runtime.delivery).toMatchObject({ rulesAppendix: "codex.md", playbookInText: true });
  // The session files of the workers Klyro starts there.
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
  const launch = { name: "klyro-worker-test", settingsFile: "/data/settings", pluginDir: null, model: null, effort: null, appendSystemPrompt: null, confined: false };
  try {
    return !runtime.launchArgs(launch).includes("--profile");
  } catch {
    return true;
  }
}

it("declares pre-tool-hook, and a launch passes the profile that holds the file rules", () => {
  const runtime = codex();
  expect(runtime.capabilities.has("pre-tool-hook")).toBe(true);
  expect(startsUnheld(runtime)).toBe(false);
  // What the check is for: a made-up runtime with the same capabilities whose launch no profile holds.
  const opened = { capabilities: runtime.capabilities };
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

  const used = (usage: unknown) => ({ ...completed, usage });
  const usage = { input_tokens: 100, cached_input_tokens: 60, output_tokens: 7 };
  const spent = { newInput: 40, cachedInput: 60, output: 7 };

  it("says what the turn used, the cached tokens apart, also before a warning", async () => {
    expect(await ask([...started, message("answer"), used(usage)])).toEqual({ ok: true, reply: "answer", spent });
    expect(await ask([...started, message("answer"), used(usage), item("error", { message: "w" })])).toEqual({ ok: true, reply: "answer", spent });
  });

  it.each([
    ["missing", undefined],
    ["no object", "100"],
    ["without the cached tokens", { input_tokens: 100, output_tokens: 7 }],
    ["negative", { ...usage, output_tokens: -7 }],
    ["a text", { ...usage, input_tokens: "100" }],
    ["more cached than input tokens", { ...usage, cached_input_tokens: 101 }],
  ])("gives the same reply without it when the usage is %s", async (_what, given) => {
    expect(await ask([...started, message("answer"), used(given)])).toEqual({ ok: true, reply: "answer" });
  });

  it("says what a completed turn used that is refused for tool activity, and nothing for a failed one", async () => {
    expect(await ask([...started, item("command_execution"), message("answer"), used(usage)])).toEqual({ ...refused, spent });
    expect(await ask([...started, message("answer"), { type: "turn.failed", usage }])).toEqual(refused);
    expect(await ask([...started, message("answer"), used(usage)], { code: 1, stderr: "it broke" })).toEqual({ ok: false, error: "codex exited 1: it broke" });
  });

  it("names the exit code and the last line of stderr", async () => {
    expect(await ask([], { code: 2, stderr: "first\nunexpected argument\n" })).toEqual({ ok: false, error: "codex exited 2: unexpected argument" });
  });
});

it("gives an error, and does not start Codex, when CODEX_HOME cannot be denied", async () => {
  let started = false;
  const run = async () => { started = true; return { code: 0, stdout: "", stderr: "" }; };
  // Not "relative": a value of 8 characters is replaced in the error, where Klyro's own words hold that one.
  const answer = await codex().ask(run, { prompt: "question", model: null, env: { CODEX_HOME: "codex/home" }, timeoutMs: 2000 });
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

describe("on a model server of this machine", () => {
  const BASE = "http://127.0.0.1:11434/v1";
  const MODEL = "qwen3.6:35b";
  const MARKER = "stderrmarker";
  const NOT_STARTED = { ok: false, error: expect.stringContaining("was not started: ") };
  const listing = (...ids: string[]) => async () => Response.json({ data: ids.map((id) => ({ id })) });
  const answer = `${JSON.stringify({ type: "thread.started" })}\n${JSON.stringify({ type: "turn.started" })}\n${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "the reply" } })}\n${JSON.stringify({ type: "turn.completed" })}\n`;
  const OWNER = {
    PATH: "/bin", CODEX_HOME: "/klyro-test/codex", CODEX_API_KEY: "k", OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://elsewhere.example",
    HTTP_PROXY: "http://p", HTTPS_PROXY: "http://p", ALL_PROXY: "http://p", http_proxy: "http://p", https_proxy: "http://p", all_proxy: "http://p", NO_PROXY: "corp.example",
  };

  interface Exec { readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv; readonly home: string; readonly timeoutMs: number | undefined }
  interface World { readonly local?: boolean; readonly model?: string | null; readonly request?: typeof fetch; readonly code?: number; readonly signal?: AbortSignal; readonly during?: () => void; readonly clock?: { now(): number } }

  /** Runs an ask or a helper with a scripted Codex, and gives its result and each `codex exec` it started. */
  async function start(kind: "ask" | "helper", { local = true, model = null, request = listing(MODEL) as typeof fetch, code = 0, signal = new AbortController().signal, during, clock }: World = {}) {
    const execs: Exec[] = [];
    const state = await tempDir();
    // The run's environment names another state folder, which must stay empty.
    const elsewhere = await tempDir();
    const run: Runner = async (_program, args, options) => {
      if (args[0] === "sandbox") return { code: 0, stdout: HELPER_ISOLATED, stderr: "" };
      const env = options!.env!;
      const home = env.CODEX_HOME ?? "";
      if (local) {
        expect(await readdir(home)).toEqual([]);
        expect((await lstat(home)).mode & 0o777).toBe(0o700);
        expect(dirname(home)).toBe(join(await realpath(state), "run"));
        // What Codex leaves there goes too.
        await writeFile(join(home, "state"), "x");
      }
      execs.push({ args, env, home, timeoutMs: options!.timeoutMs });
      during?.();
      return { code, stdout: answer, stderr: `${MARKER}\n` };
    };
    const env = { ...OWNER, HOME: await tempDir(), KLYRO_STATE_DIR: elsewhere };
    const entry = { kind: "codex", ...(local ? { localModel: { baseUrl: BASE, model: MODEL, contextTokens: 65_536 } } : {}) };
    const runtime = resolveRuntime(parseConfig({ runtimes: { desk: entry } }), "desk", { request, ...(clock === undefined ? {} : { clock }), stateDir: state } as RuntimeDeps);
    const result = kind === "ask"
      ? await runtime.ask(run, { prompt: "p", model, env, timeoutMs: 2000 })
      : await runtime.runHelper!(run, { command: "/c/codex", system: "s", prompt: "p", model, tools: [], settingsFile: "", pluginDir: "", cwd: "/w", env, timeoutMs: 2000, signal });
    for (const { home } of local ? execs : []) await expect(lstat(home)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(elsewhere)).toEqual([]);
    await expectOnlyEmptyRun(state);
    return { result, execs };
  }
  /** The values of `flag`, without the profile, whose name is new in each run. */
  const values = (args: readonly string[], flag: string) => args.flatMap((arg, i) => (args[i - 1] === flag && !/^(?:default_permissions=|permissions\.)/.test(arg) ? [arg] : []));

  describe.each(["ask", "helper"] as const)("%s", (kind) => {
    it("adds exactly the server's settings, the model and one feature that is off", async () => {
      const own = (await start(kind)).execs[0]!.args;
      const plain = (await start(kind, { local: false })).execs[0]!.args;
      expect(values(own, "-c")).toEqual([
        ...values(plain, "-c"),
        'model_provider="klyro-local"',
        'model_providers.klyro-local.name="Klyro local model"',
        `model_providers.klyro-local.base_url="${BASE}"`,
        'model_providers.klyro-local.wire_api="responses"',
        "model_providers.klyro-local.requires_openai_auth=false",
        "model_context_window=65536",
        "analytics.enabled=false",
        "feedback.enabled=false",
      ]);
      expect(values(own, "--disable")).toEqual([...values(plain, "--disable"), "statsig_gates"]);
      expect([values(own, "--model"), values(plain, "--model")]).toEqual([[MODEL], []]);
      // Eight settings, one feature and the model, each with its flag, and nothing else.
      expect(own).toHaveLength(plain.length + 20);
    });

    it("gives Codex a new, empty home, no proxy and no variable of the owner's that moves it", async () => {
      const { result, execs } = await start(kind);
      expect(result).toMatchObject({ ok: true });
      const { env, home } = execs[0]!;
      const moved = Object.keys(env).filter((name) => /^(?:CODEX_|OPENAI_)|^(?:https?|all)_proxy$/i.test(name));
      expect(moved.sort()).toEqual(kind === "ask" ? ["CODEX_EXEC_SERVER_URL", "CODEX_HOME"] : ["CODEX_HOME"]);
      expect(env).toMatchObject({ NO_PROXY: "corp.example,127.0.0.1,::1", no_proxy: "127.0.0.1,::1" });
      expect((await start(kind)).execs[0]!.home).not.toBe(home);
    });

    it("names the exit code and the server when Codex fails, and nothing Codex printed", async () => {
      const { result, execs } = await start(kind, { code: 1 });
      expect(execs).toHaveLength(1);
      expect(result).toMatchObject({ ok: false, error: `${kind === "ask" ? "codex" : "/c/codex"} exited 1 while it used the model server at ${BASE}` });
      expect(JSON.stringify(result)).not.toContain(MARKER);
    });

    it.each<[string, World, string]>([
      ["for another model", { model: "gpt-x" }, `it runs only its configured model, ${MODEL}`],
      ["when no server answers", { request: async () => { throw new Error(MARKER); } }, `no model server answers at ${BASE}; start it`],
      ["when the server does not list the model", { request: listing("other") }, `the model server at ${BASE} does not list ${MODEL}`],
    ])("starts no codex exec %s", async (_when, world, reason) => {
      const { result, execs } = await start(kind, world);
      expect(execs).toEqual([]);
      expect(result).toMatchObject(NOT_STARTED);
      expect(result).toMatchObject({ error: expect.stringContaining(reason) });
    });

    it("has a home its own profile does not deny to Codex", async () => {
      const { args, home } = (await start(kind)).execs[0]!;
      const denied = [...args.join(" ").matchAll(/"([^"]+)"="deny"/g)].map(([, path = ""]) => path);
      expect(denied.some((path) => path.endsWith("/decisions"))).toBe(true);
      // A helper's profile denies the temp folder, where only this test's state folder lies, so the entries from the state folder down count.
      const state = dirname(dirname(home));
      expect(denied.filter((path) => path.startsWith(state) && (home === path || home.startsWith(`${path}/`)))).toEqual([]);
    });

    it("counts the read of the list within the time limit", async () => {
      let now = 0;
      const clock = { now: () => now };
      const slow = (ms: number) => async () => { now += ms; return Response.json({ data: [{ id: MODEL }] }); };
      expect((await start(kind, { clock, request: slow(500) })).execs[0]!.timeoutMs).toBe(1500);
      const late = await start(kind, { clock, request: slow(2000) });
      expect(late.execs).toEqual([]);
      expect(late.result).toMatchObject(NOT_STARTED);
    });
  });

  it("starts nothing when a file is in the new home, and removes it", async () => {
    const stateDir = await tempDir();
    const made: string[] = [];
    const runFolder: typeof withRunFolder = (state, name, use) =>
      withRunFolder(state, name, async (home) => {
        await writeFile(join(home, ".env"), "HTTP_PROXY=http://p");
        made.push(home);
        return use(home);
      });
    const run = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
    const local = { baseUrl: BASE, model: MODEL, contextTokens: 65_536 };
    const result = await runOnLocalModel(local, { request: listing(MODEL) as typeof fetch, stateDir, runFolder }, { command: "codex", model: null, env: {}, timeoutMs: 2000 }, run);
    expect(result).toEqual({ error: "codex was not started: something else put a file into its new, empty home folder" });
    expect(run).not.toHaveBeenCalled();
    expect(made).toHaveLength(1);
    await expectOnlyEmptyRun(stateDir);
  });

  it("runs the blind pick with its home in Klyro's own state folder, whatever its environment names", async () => {
    const paths = await tempPaths();
    const elsewhere = await tempDir();
    await mkdir(dirname(paths.configFile), { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ runtimes: { desk: { kind: "codex", localModel: { baseUrl: BASE, model: MODEL, contextTokens: 65_536 } } }, inbox: { blindPickRuntime: "desk" } }));
    const homes: string[] = [];
    const run: Runner = async (_program, _args, options) => {
      homes.push(dirname(options?.env?.CODEX_HOME ?? ""));
      return { code: 1, stdout: "", stderr: "" };
    };
    const { inbox } = await createInbox({ paths, run, env: { HOME: await tempDir(), PATH: "/bin", KLYRO_STATE_DIR: elsewhere }, localFetch: listing(MODEL) as typeof fetch });
    await inbox.post(sampleDecision({ important: true }));
    expect(homes).toEqual([join(await realpath(paths.stateDir), "run")]);
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it("still denies the sign-in in the owner's CODEX_HOME to an ask", async () => {
    const { args } = (await start("ask")).execs[0]!;
    expect(args.join(" ")).toContain('"/klyro-test/codex/auth.json"="deny"');
  });

  it("starts nothing for a helper stopped while the list is read, and removes the home of one stopped later", async () => {
    const early = new AbortController();
    const request = ((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("aborted")));
      early.abort();
    })) as typeof fetch;
    const stopped = { ok: false, error: "/c/codex was stopped" };
    const first = await start("helper", { signal: early.signal, request });
    expect(first.execs).toEqual([]);
    expect(first.result).toMatchObject(stopped);
    const later = new AbortController();
    const second = await start("helper", { signal: later.signal, during: () => later.abort() });
    expect(second.execs).toHaveLength(1);
    expect(second.result).toMatchObject(stopped);
  });
});
