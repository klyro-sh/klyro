import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { blindPickRuntime, resolveRuntime } from "../src/runtimes/index.js";
import { runBlindPick } from "../src/decisions/blind.js";
import { DecisionStore } from "../src/decisions/store.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeClock, tempDir } from "./helpers.js";
import { askLocal, LOCAL_PI_SETTINGS } from "../src/runtimes/local-pi/index.js";
import { localReadiness } from "../src/runtimes/local-pi/readiness.js";
import { readReply } from "../src/runtimes/local-pi/reply.js";
import { type Runner, tooMuchOutput } from "../src/exec.js";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolvePaths } from "../src/paths.js";
import { buildProgram } from "../src/cli.js";
import { createInbox, createWebViews } from "../src/context.js";

/** Klyro's state folder, where Pi gets its folder. */
let stateDir: string;
beforeEach(async () => {
  stateDir = await tempDir();
});

const local = { server: "rec", model: "flint" } as const;
const runtimes = { offline: { kind: "local-pi", local } };
const input = { model: null, prompt: "Which test?", env: { HOME: "/user", PATH: "/bin", GH_TOKEN: "fixture" }, timeoutMs: 2000 };
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
const status = JSON.stringify({ ready: true, model: "flint", endpoint: "http://127.0.0.1:11500/v1", context: 262144 });
const message = { role: "assistant", provider: "rec", model: "flint", content: [{ type: "text", text: "answer" }],
  stopReason: "stop", usage: { input: 5, output: 1, totalTokens: 6, cacheRead: 0, cacheWrite: 0 } };
const user = { role: "user", content: "Which test?" };
const compatible = { server: "openai-compatible", model: "fixture", baseUrl: "http://127.0.0.1:11434/v1" } as const;
const stream = [
  { type: "session" }, { type: "agent_start" }, { type: "turn_start" },
  { type: "message_start", message: user }, { type: "message_end", message: user },
  { type: "message_start", message }, { type: "message_end", message },
  { type: "turn_end", message }, { type: "agent_end", messages: [user, message] },
];
const encode = (events: unknown[]) => events.map(e => JSON.stringify(e)).join("\n");
const output = encode(stream);

it("only permits explicit one-shot use with the configured model", () => {
  const config = parseConfig({ runtimes, inbox: { blindPickRuntime: "offline" } });
  const rt = resolveRuntime(config, "offline");
  expect(rt.kind).toBe("local-pi");
  expect(rt.capabilities.size).toBe(0);
  expect(() => parseConfig({ runtimes, defaultRuntime: "offline" })).toThrow("one-shot");
  for (const role of ["worker", "manager", "triage"]) {
    expect(() => parseConfig({ runtimes, sessions: { [role]: { runtime: "offline" } } })).toThrow("one-shot");
  }
  expect(() => parseConfig({ runtimes, inbox: { blindPickRuntime: "offline", blindPickModel: "other" } })).toThrow("match");
});

it("uses the configured local model for a blind pick with no model override", async () => {
  const config = parseConfig({ runtimes, inbox: { blindPickRuntime: "offline" } });
  const store = new DecisionStore({ dir: await tempDir(), clock: new FakeClock() });
  const { decision } = await store.post(sampleDecision({ important: true }));
  const pick = await runBlindPick(decision, {
    runtime: resolveRuntime(config, blindPickRuntime(config), { stateDir }), env: input.env,
    model: config.inbox.blindPickModel,
    run: async (_, args, opts) => ok(args[0] === "status" ? status :
      output.replaceAll(JSON.stringify(user.content), () => JSON.stringify(opts!.input))
        .replaceAll('"answer"', '"PICK: disk\\nREASON: Offline."')),
  });
  expect(pick).toEqual({ state: "done", picked: "disk", reason: "Offline." });
});

it("says what an ask used, and leaves that out of what klyro local-ask prints", async () => {
  const usage = { input: 5, output: 1, cacheRead: 4, cacheWrite: 3, totalTokens: 13 };
  const printed = output.replaceAll(JSON.stringify(message.usage), JSON.stringify(usage));
  const run: Runner = async (_, args) => ok(args[0] === "status" ? status : printed);
  const runtime = resolveRuntime(parseConfig({ runtimes }), "offline", { stateDir });
  const answer = { ok: true, model: "flint", reply: "answer", usage, costUsd: 0 };
  expect(await runtime.ask(run, input)).toEqual({ ...answer, spent: { newInput: 8, cachedInput: 4, output: 1 } });

  const paths = resolvePaths({ KLYRO_CONFIG_DIR: stateDir, KLYRO_STATE_DIR: stateDir }, stateDir);
  await writeFile(paths.configFile, JSON.stringify({ runtimes }));
  let out = "";
  const program = buildProgram({ paths, env: input.env, stdin: async () => input.prompt, interactive: async () => 0, run, out: (text) => (out += text), fail: () => {} });
  await program.parseAsync(["node", "klyro", "local-ask", "offline"]);
  expect(out).toBe(`${JSON.stringify(answer)}\n`);
});

it("fails an ask whose usage is missing or malformed, and does not say what it used", async () => {
  const runtime = resolveRuntime(parseConfig({ runtimes }), "offline", { stateDir });
  for (const bad of [output.replaceAll("usage", "missing"), output.replaceAll('"input":5', '"input":-5')]) {
    const run: Runner = async (_, args) => ok(args[0] === "status" ? status : bad);
    expect(await runtime.ask(run, input)).toEqual({ ok: false, error: expect.stringContaining("Pi's reply was incomplete") });
  }
});

it("rejects a valid turn for a different request and malformed tool result containers", async () => {
  const run: Runner = async (_, args) => ok(args[0] === "status" ? status : output);
  await expect(askLocal(run, local, { ...input, prompt: "Different question" }, { stateDir })).rejects.toThrow();
  expect(() => readReply(output, local, "    " + input.prompt)).toThrow();
  expect(() => readReply(output.replaceAll(input.prompt, "    " + input.prompt), local, input.prompt)).toThrow();
  await expect(askLocal(async (_, args, opts) => {
    if (args[0] === "status") return ok(status);
    expect(opts?.input).toBe(input.prompt);
    return ok(output);
  }, local, { ...input, prompt: input.prompt + "\n" }, { stateDir })).resolves.toMatchObject({ reply: "answer" });
  for (const toolResults of [{}, { length: 0 }, false, null, ""]) {
    const bad = stream.map(event => event.type === "turn_end" ? { ...event, toolResults } : event);
    expect(() => readReply(encode(bad), local, input.prompt)).toThrow();
  }
});

it("rejects tool updates, tool results and conflicting final messages", () => {
  expect(() => readReply(output + '\n{"type":"agent_settled","toolResults":[{}]}', local, input.prompt)).toThrow();
  expect(() => readReply(output + '\n{"type":"agent_settled","aborted":true}', local, input.prompt)).toThrow();
  for (const event of [
    { type: "message_update", assistantMessageEvent: { type: "toolcall_start" } },
    { type: "message_end", message: { role: "toolResult" } },
    { type: "message_update", assistantMessageEvent: { type: "text_delta" },
      message: { ...message, content: [{ type: "toolCall" }] } },
  ]) expect(() => readReply(encode([...stream.slice(0, 6), event, ...stream.slice(6)]), local, input.prompt)).toThrow();
  const end = { type: "agent_end", messages: [user, { ...message, model: "different" }] };
  expect(() => readReply(encode([...stream.slice(0, -1), end]), local, input.prompt)).toThrow();
  expect(() => readReply(encode([...stream.slice(0, -1), { type: "turn_start" }, stream.at(-1)]), local, input.prompt)).toThrow();
});

it("rejects tool content even with identical user prompts, and separately rejects a changed final prompt", () => {
  const promptStream = (prompt: unknown, final: unknown) => encode([
    ...stream.slice(0, 3), { type: "message_start", message: prompt }, { type: "message_end", message: prompt },
    ...stream.slice(5, -1), { type: "agent_end", messages: [final, message] },
  ]);
  const tool = { role: "user", content: [{ type: "toolCall" }] };
  expect(readReply(promptStream(user, user), local, input.prompt).reply).toBe("answer");
  expect(() => readReply(promptStream(tool, tool), local, input.prompt)).toThrow();
  expect(() => readReply(promptStream(user, { ...user, content: "changed" }), local, input.prompt)).toThrow();
});

it("keeps malformed Pi output out of local-ask errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "local-ask-test-"));
  try {
    const paths = resolvePaths({ KLYRO_CONFIG_DIR: dir }, dir);
    await writeFile(paths.configFile, JSON.stringify({ runtimes }));
    const program = buildProgram({
      paths, env: input.env, stdin: async () => input.prompt, interactive: async () => 0,
      run: async (_, args) => ok(args[0] === "status" ? status : "private diagnostics"),
      out: () => { throw new Error("unexpected output"); }, fail: () => {},
    });
    await expect(program.parseAsync(["node", "klyro", "local-ask", "offline"]))
      .rejects.toThrow(/^Local Pi \(offline\): Pi's reply was incomplete or in a form Klyro cannot read \(known to work with Pi 1\.10\.0\)$/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("checks Rec before launching a tool-free Pi in a disposable directory", async () => {
  let directory = "";
  const run: Runner = async (command, args, options) => {
    expect(command).toBe("rec");
    if (args[0] === "status") return ok(status);
    expect(args).toEqual(expect.arrayContaining(["launch", "pi", "--offline", "--no-tools", "--no-extensions", "--no-context-files", "--no-session"]));
    expect(args.slice(-4)).toEqual(["--system-prompt", "", "--append-system-prompt", ""]);
    expect(options?.input).toBe(input.prompt);
    expect(options?.env?.GH_TOKEN).toBeUndefined();
    directory = options!.cwd!;
    expect((await stat(directory)).isDirectory()).toBe(true);
    expect(dirname(directory)).toBe(await realpath(join(stateDir, "run")));
    expect(options?.env?.TMPDIR).toBe(directory);
    return ok(output);
  };
  expect(await askLocal(run, local, input, { stateDir })).toMatchObject({ reply: "answer", usage: { totalTokens: 6 }, costUsd: 0 });
  await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  const calls: string[] = [];
  await expect(askLocal(async (_, args) => {
    calls.push(args[0]!);
    return ok(status.replace("true", "false"));
  }, local, input)).rejects.toThrow();
  expect(calls).toEqual(["status"]);
});

it("accepts Pi settlement but rejects tools, model changes, partial answers and missing usage", () => {
  expect(readReply(output + '\n{"type":"agent_settled"}', local, input.prompt).reply).toBe("answer");
  for (const bad of [output.replace("flint", "other"), output.replaceAll("usage", "missing"), output.replace("agent_end", "error"),
    output.replaceAll("stop", "interrupted"), output.replace("message_end", "tool_execution_start"), output + "\n" + output])
    expect(() => readReply(bad, local, input.prompt)).toThrow();
});

it("runs standalone Pi with the discovered model in its private directory", async () => {
  const config = compatible;
  const run: Runner = async (command, args, opts) => {
    expect(command).toBe("pi");
    if (args[0] === "--version") return ok("1.10.0");
    expect(args).toEqual(expect.arrayContaining(["--no-tools", "--no-context-files", "--provider", "local", "--model", "fixture"]));
    expect(opts?.env).toMatchObject({ PI_CODING_AGENT_DIR: opts?.cwd, HOME: opts?.cwd, TMPDIR: opts?.cwd });
    expect(dirname(opts!.cwd!)).toBe(await realpath(join(stateDir, "run")));
    const models = z.object({ providers: z.object({ local: z.object({
      baseUrl: z.string(), models: z.array(z.object({ id: z.string() })),
    }) }) }).parse(JSON.parse(await readFile(join(opts!.cwd!, "models.json"), "utf8")));
    expect(models.providers.local).toMatchObject({ baseUrl: config.baseUrl, models: [{ id: config.model }] });
    return ok(output.replaceAll('"rec"', '"local"').replaceAll('"flint"', '"fixture"'));
  };
  const answer = await askLocal(run, config, input, { stateDir, request: async () => Response.json({ data: [{ id: "fixture" }] }) });
  expect(answer).toMatchObject({ model: "fixture", reply: "answer", costUsd: 0 });
  expect(await readdir(join(stateDir, "run"))).toEqual([]);
});

it("answers with a failure and starts no Pi without a folder for it", async () => {
  await writeFile(join(stateDir, "run"), "");
  const runtime = resolveRuntime(parseConfig({ runtimes }), "offline", { stateDir });
  const run: Runner = async (_, args) => (args[0] === "status" ? ok(status) : expect.fail("Pi must not start"));
  expect(await runtime.ask(run, input)).toEqual({ ok: false, error: "Local Pi (offline): the request could not be started" });
});

it("checks the exact loopback model and forbids redirects", async () => {
  const config = compatible;
  const run: Runner = async () => ok("1.10.0");
  const check = (request: typeof fetch) => localReadiness(run, config, request);
  expect(await check(async (url, opts) => {
    expect(url).toBe(config.baseUrl + "/models");
    expect(opts?.redirect).toBe("error");
    return Response.json({ data: [{ id: "fixture" }] });
  })).toMatchObject({ state: "ready", version: "1.10.0" });
  for (const data of [[], [{ id: "other" }]]) {
    expect(await check(async () => Response.json({ data }))).toMatchObject({ state: "not-ready", problem: expect.stringContaining("does not list fixture") });
  }
  for (const baseUrl of ["https://example.com/v1", "http://127.0.0.1:99999/v1", "http://127.0.0.1:1234/v1?token=x"])
    expect(LOCAL_PI_SETTINGS.safeParse({ ...config, baseUrl }).success).toBe(false);
});

const started = { type: "compaction_start", reason: "threshold" };
const ended = { type: "compaction_end", reason: "threshold", aborted: false, willRetry: false };

it.each([
  // Pi 0.73.1 exits before it prints how the compaction ended.
  { after: "a compaction still running at exit", events: [started] },
  { after: "a finished compaction", events: [started, { ...ended, result: { summary: "private", firstKeptEntryId: "1", tokensBefore: 6 } }] },
  { after: "a failed compaction", events: [started, { ...ended, errorMessage: "private" }] },
  { after: "a compaction and settlement", events: [started, ended, { type: "agent_settled", aborted: false }] },
])("reads the reply before $after", ({ events }) => {
  expect(readReply(encode([...stream, ...events]), local, input.prompt).reply).toBe("answer");
});

it("rejects a compaction before the end, for an overflow or in the wrong order, and anything after it", () => {
  for (const at of stream.keys()) {
    expect(() => readReply(encode([...stream.slice(0, at), started, ended, ...stream.slice(at)]), local, input.prompt)).toThrow();
  }
  for (const events of [
    [{ ...started, reason: "overflow" }],
    [started, { ...ended, reason: "overflow" }],
    [started, { ...ended, willRetry: true }],
    [ended],
    [ended, started],
    [started, started],
    [started, ended, { type: "agent_start" }],
    [{ type: "agent_settled" }, started],
    [{ ...started, toolResults: [{}] }],
  ]) expect(() => readReply(encode([...stream, ...events]), local, input.prompt)).toThrow();
});

it("accepts a system message, but not one that declares tools", () => {
  const withSystem = (system: object) => encode([
    ...stream.slice(0, 3), { type: "message_start", message: system }, { type: "message_end", message: system },
    ...stream.slice(3, -1), { type: "agent_end", messages: [system, user, message] },
  ]);
  const system = { role: "system", content: "Be brief." };
  expect(readReply(withSystem(system), local, input.prompt).reply).toBe("answer");
  expect(() => readReply(withSystem({ ...system, toolsAdded: [{ name: "bash" }] }), local, input.prompt)).toThrow();
});

/** What Pi 0.73.1 prints for a reply of `tokens` four-character tokens: every update holds the reply so far twice. */
function oldPiOutput(tokens: number): string {
  const reply = (count: number) => ({ ...message, content: [{ type: "text", text: "word".repeat(count) }] });
  const updates = Array.from({ length: tokens }, (_, i) => JSON.stringify({
    type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "word", partial: reply(i + 1) }, message: reply(i + 1),
  }));
  const done = reply(tokens);
  return [encode(stream.slice(0, 5)), encode([{ type: "message_start", message: reply(0) }]), ...updates,
    encode([{ type: "message_end", message: done }, { type: "turn_end", message: done }, { type: "agent_end", messages: [user, done] }])].join("\n");
}

it("allows Rec's repeated output the documented reply length", async () => {
  let cap = 0;
  const printed = oldPiOutput(3900);
  const run: Runner = async (_, args, options) => {
    if (args[0] === "status") return ok(status);
    cap = options!.maxOutputBytes!;
    return ok(printed);
  };
  expect((await askLocal(run, local, input, { stateDir })).reply).toHaveLength(3900 * 4);
  expect(Buffer.byteLength(printed)).toBeGreaterThan(16 * 1024 * 1024);
  expect(Buffer.byteLength(printed)).toBeLessThanOrEqual(cap);
  expect(cap).toBe(64 * 1024 * 1024);
});

it.each([
  { id: "offline", entries: runtimes, program: "rec", mb: 64 },
  { id: "desk", entries: { desk: { kind: "local-pi", local: compatible } }, program: "pi", mb: 16 },
])("names a reply over the output limit of $program", async ({ id, entries, program, mb }) => {
  const runtime = resolveRuntime(parseConfig({ runtimes: entries }), id, { stateDir, request: async () => Response.json({ data: [{ id: "fixture" }] }) });
  const run: Runner = async (command, args, options) => {
    if (args[0] === "status") return ok(status);
    if (args[0] === "--version") return ok("1.10.0");
    return { code: 1, stdout: "private", stderr: tooMuchOutput(command, options!.maxOutputBytes!) };
  };
  expect(await runtime.ask(run, input)).toEqual({ ok: false, error: `Local Pi (${id}): the reply is too long: ${program}: printed more than ${mb} MB` });
});

const UNREADABLE = "Pi's reply was incomplete or in a form Klyro cannot read (known to work with Pi 1.10.0)";

it.each([
  { failure: "nonzero exit despite valid output", code: 7, stdout: output, error: "rec exited 7 during the request" },
  { failure: "a killed run", code: 124, stdout: output, error: "timed out after 2 s" },
  { failure: "malformed JSON", code: 0, stdout: "private output", error: UNREADABLE },
  { failure: "incomplete response", code: 0, stdout: output.replace("agent_end", "error"), error: UNREADABLE },
])("removes the directory and names the step for $failure", async ({ code, stdout, error }) => {
  const rt = resolveRuntime(parseConfig({ runtimes }), "offline", { stateDir });
  let directory = "";
  const run: Runner = async (_, args, options) => {
    if (args[0] === "status") return ok(status);
    directory = options!.cwd!;
    return { code, stdout, stderr: "private diagnostics " + input.prompt };
  };
  expect(await rt.ask(run, input)).toEqual({ ok: false, error: `Local Pi (offline): ${error}` });
  expect(directory).toBeTruthy();
  await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("charges readiness against the Pi timeout and skips launch when time runs out", async () => {
  let now = 0;
  const clock = { now: () => now };
  const budgets: (number | undefined)[] = [];
  let elapsed = 750;
  const run: Runner = async (_, args, options) => {
    budgets.push(options?.timeoutMs);
    if (args[0] !== "status") return ok(output);
    now += elapsed;
    return ok(status);
  };
  await askLocal(run, local, input, { clock, stateDir });
  expect(budgets).toEqual([2000, 1250]);
  await expect(askLocal(async (_, args) => {
    if (args[0] === "status") return ok(status);
    now += input.timeoutMs + 1;
    return ok(output);
  }, local, input, { clock, stateDir })).rejects.toThrow("timed out after 2 s");
  budgets.length = 0;
  elapsed = input.timeoutMs;
  await expect(askLocal(run, local, input, { clock, stateDir })).rejects.toThrow("timed out after 2 s");
  expect(budgets).toEqual([2000]);
});

const DESK = { desk: { kind: "local-pi", local: compatible } };
const listed = async () => Response.json({ data: [{ id: "fixture" }] });

it.each<{ step: string; run: Runner; request?: typeof fetch; error: string }>([
  { step: "Pi missing", run: async () => ({ code: 127, stdout: "", stderr: "" }), error: "pi not found or not working; install Pi: https://pi.dev" },
  { step: "server unreachable", run: async () => ok("1.10.0"), request: async () => { throw new TypeError("private cause"); }, error: "no model server answers at http://127.0.0.1:11434/v1; start it" },
  { step: "server error", run: async () => ok("1.10.0"), request: async () => new Response("private body", { status: 500 }), error: "the model server at http://127.0.0.1:11434/v1 answered HTTP 500 for its model list" },
  { step: "unreadable model list", run: async () => ok("1.10.0"), request: async () => new Response("private body"), error: "the model server at http://127.0.0.1:11434/v1 gave a model list Klyro cannot read" },
  { step: "model not listed", run: async () => ok("1.10.0"), request: async () => Response.json({ data: [{ id: "other" }] }), error: "the model server at http://127.0.0.1:11434/v1 does not list fixture" },
  { step: "a reply from an unknown Pi version", run: async (_, args) => ok(args[0] === "--version" ? "pi 9.9.9" : "private reply"), error: "Pi's reply was incomplete or in a form Klyro cannot read (Pi 9.9.9, known to work with Pi 1.10.0)" },
])("names the failing step without private text: $step", async ({ run, request, error }) => {
  const runtime = resolveRuntime(parseConfig({ runtimes: DESK }), "desk", { stateDir, request: request ?? listed });
  expect(await runtime.ask(run, input)).toEqual({ ok: false, error: `Local Pi (desk): ${error}` });
});

it("takes its deadline from the clock the caller passes", async () => {
  const clock = new FakeClock();
  const runtime = resolveRuntime(parseConfig({ runtimes }), "offline", { clock, stateDir });
  const run: Runner = async (_, args) => {
    if (args[0] !== "status") throw new Error("Pi must not start");
    await clock.sleep(input.timeoutMs);
    return ok(status);
  };
  expect(await runtime.ask(run, input)).toEqual({ ok: false, error: "Local Pi (offline): timed out after 2 s" });
});

it("refuses an empty prompt, another model and a prompt over the context before inference", async () => {
  const run: Runner = async (_, args) => (args[0] === "status" ? ok(status.replace("262144", "4")) : expect.fail("Pi must not start"));
  const refused = async (over: Partial<typeof input> | { model: string }) => askLocal(run, local, { ...input, ...over }, { stateDir }).then(() => "accepted", (error: Error) => error.message);
  expect(await refused({ prompt: " \n" })).toBe("the prompt is empty");
  expect(await refused({ model: "other" })).toBe("it runs only its configured model, flint");
  expect(await refused({})).toBe("the prompt is over 8 bytes, the most this model takes");
});

it.each([
  [{ runtimes: { "claude-code": { kind: "local-pi", local } } }, "runtimes.claude-code: this id is Claude Code's"],
  [{ runtimes: { offline: { kind: "local-pi" } } }, "runtimes.offline.local: a local-pi runtime needs its server and model"],
  [{ runtimes: { offline: { kind: "local-pi", local, plugin: false } } }, "runtimes.offline.plugin: a local-pi runtime takes only local"],
  [{ runtimes: { second: { kind: "claude-code", local } } }, "runtimes.second.local: only a local-pi runtime takes it"],
])("refuses a wrong entry, naming the key: %j", (config, message) => {
  expect(() => parseConfig(config)).toThrow(message);
});

it("refuses local-ask on a runtime that is not local-pi, before it reads the prompt", async () => {
  const dir = await tempDir();
  const paths = resolvePaths({ KLYRO_CONFIG_DIR: dir }, dir);
  await writeFile(paths.configFile, JSON.stringify({ runtimes }));
  const program = buildProgram({
    paths, env: input.env, stdin: async () => expect.fail("read the prompt"), interactive: async () => 0,
    run: async () => expect.fail("ran a program"), out: () => {}, fail: () => {},
  });
  for (const id of ["claude-code", "gone"]) {
    await expect(program.parseAsync(["node", "klyro", "local-ask", id])).rejects.toThrow(`"${id}" is not a local-pi runtime; configured: offline`);
  }
});

it("says when Rec's status does not answer in time", async () => {
  const runtime = resolveRuntime(parseConfig({ runtimes }), "offline", { stateDir });
  const run: Runner = async () => ({ code: 124, stdout: "", stderr: "" });
  expect(await runtime.ask(run, input)).toEqual({ ok: false, error: "Local Pi (offline): `rec status` did not answer in time; check Rec" });
});

it.each([
  { code: 127, found: { state: "missing", problem: "pi not found or not working; install Pi: https://pi.dev" } },
  { code: 124, found: { state: "not-ready", version: null, problem: "`pi --version` did not answer in time; check Pi" } },
  { code: 3, found: { state: "not-ready", version: null, problem: "`pi --version` exited 3; run it yourself to see why" } },
])("tells a Pi that is missing from one that fails: exit $code", async ({ code, found }) => {
  const request = vi.fn<typeof fetch>();
  const run: Runner = async () => ({ code, stdout: "private 1.10.0", stderr: "private diagnostics" });
  expect(await localReadiness(run, compatible, request)).toEqual(found);
  expect(request).not.toHaveBeenCalled();
});

/** Klyro's deps with a `desk` runtime whose model server only `localFetch` reaches; the global `fetch` throws. */
async function deskDeps(run: Runner) {
  const dir = await tempDir();
  const paths = resolvePaths({ KLYRO_CONFIG_DIR: join(dir, "config"), KLYRO_STATE_DIR: join(dir, "state") }, dir);
  await mkdir(dirname(paths.configFile), { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ runtimes: DESK, inbox: { blindPickRuntime: "desk" } }));
  return { paths, env: { HOME: dir, PATH: "/bin" }, run, localFetch: vi.fn<typeof fetch>(listed) };
}

/** Pi 1.10.0 answering `reply` to whatever prompt it gets; every other program fails. */
const deskPi = (reply: string): Runner => async (command, args, opts) => {
  if (command !== "pi") return { code: 127, stdout: "", stderr: "" };
  if (args[0] === "--version") return ok("1.10.0");
  return ok(output.replaceAll('"rec"', '"local"').replaceAll('"flint"', '"fixture"')
    .replaceAll(JSON.stringify(user.content), () => JSON.stringify(opts!.input)).replaceAll('"answer"', () => JSON.stringify(reply)));
};

const noGlobalFetch = () => {
  vi.stubGlobal("fetch", async () => {
    throw new Error("the global fetch was used");
  });
};

it("says in klyro local-ask that Pi itself failed", async () => {
  const deps = await deskDeps(async () => ({ code: 3, stdout: "private", stderr: "private diagnostics" }));
  const program = buildProgram({ ...deps, stdin: async () => input.prompt, interactive: async () => 0, out: () => expect.fail("unexpected output"), fail: () => {} });
  await expect(program.parseAsync(["node", "klyro", "local-ask", "desk"]))
    .rejects.toThrow(/^Local Pi \(desk\): `pi --version` exited 3; run it yourself to see why$/);
});

describe("with localFetch in place of the global fetch", () => {
  beforeEach(noGlobalFetch);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("answers klyro local-ask and reports the runtime ready in klyro doctor", async () => {
    const deps = await deskDeps(deskPi("answer"));
    const klyro = async (...args: string[]) => {
      const out: string[] = [];
      await buildProgram({ ...deps, stdin: async () => input.prompt, interactive: async () => 0, out: (text) => out.push(text), fail: () => {} })
        .parseAsync(["node", "klyro", ...args]);
      return JSON.parse(out.join("")) as unknown;
    };
    expect(await klyro("local-ask", "desk")).toMatchObject({ ok: true, reply: "answer" });
    expect(await klyro("doctor", "--json")).toContainEqual(expect.objectContaining({ name: "runtime desk", status: "ok", detail: expect.stringContaining("lists fixture") }));
  });

  it.each(["klyro local-ask", "the blind pick"])("gives Pi a folder in Klyro's own state folder, not the one the environment names, for %s", async (asker) => {
    const other = await tempDir();
    const folders: string[] = [];
    const pi = deskPi("PICK: disk\nREASON: Offline.");
    const made = await deskDeps(async (command, args, opts) => {
      if (command === "pi" && args[0] !== "--version") folders.push(opts!.cwd!);
      return pi(command, args, opts);
    });
    const deps = { ...made, env: { ...made.env, KLYRO_STATE_DIR: other } };
    if (asker === "klyro local-ask") {
      await buildProgram({ ...deps, stdin: async () => input.prompt, interactive: async () => 0, out: () => {}, fail: () => {} }).parseAsync(["node", "klyro", "local-ask", "desk"]);
    } else {
      const { inbox } = await createInbox(deps);
      const { decision } = await inbox.post(sampleDecision({ important: true }));
      expect(decision.blindPick).toMatchObject({ state: "done" });
    }
    const run = join(deps.paths.stateDir, "run");
    expect(folders.map((folder) => dirname(folder))).toEqual([await realpath(run)]);
    expect(await readdir(run)).toEqual([]);
    expect(await readdir(other)).toEqual([]);
  });

  it("serves the Health view and the blind pick", async () => {
    const deps = await deskDeps(deskPi("PICK: disk\nREASON: Offline."));
    const { inbox } = await createInbox(deps);
    const { decision } = await inbox.post(sampleDecision({ important: true }));
    expect(decision.blindPick).toEqual({ state: "done", picked: "disk", reason: "Offline." });
    const asked = deps.localFetch.mock.calls.length;
    expect(await createWebViews(deps, inbox).checks(true)).toContainEqual(expect.objectContaining({ name: "runtime desk", status: "ok" }));
    expect(deps.localFetch.mock.calls.length).toBeGreaterThan(asked);
  });
});
