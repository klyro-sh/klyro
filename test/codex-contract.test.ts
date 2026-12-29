import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { codexRuntime } from "../src/runtimes/codex/index.js";
import { HELPER_ISOLATED } from "../src/runtimes/codex/sandbox.js";
import { type CodexSessionSettings, codexSessionSettingsSchema } from "../src/runtimes/codex/session-settings.js";
import type { DenyRule, HookEvent, ProbeRun } from "../src/runtimes/types.js";
import { plainScreen } from "../src/sessions/screen-redact.js";
import { APPROVE_COMMAND, BUSY, EMPTY, PLACEHOLDER, TRUST_WORKTREE, TYPED } from "./fixtures/codex/screens-0.180.0.js";
import { casesNamed, isolateEach, RUNTIME_CASES, runtimeContract, type RuntimeWorld } from "./runtime-contract.js";

// The helper check's temp folder is the one each case watches: a worker's sandbox refuses /tmp.
vi.mock("../src/runtimes/codex/temp-root.js", () => ({ get HELPER_TEMP_ROOT() { return tmpdir(); } }));

// The contract watches these functions and refuses to run without them (`isolate`).
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const refuse = (name: string) =>
    vi.fn(() => {
      throw new Error(`a runtime contract case called ${name}`);
    });
  const mocked = Object.fromEntries(Object.entries(real).map(([name, value]) => [name, typeof value === "function" ? refuse(name) : value]));
  return { ...mocked, default: mocked };
});

const codexCli =
  (login: string): ProbeRun =>
  async (_program, args) => (args[0] === "--version" ? { code: 0, stdout: "codex-cli 0.177.4\n", stderr: "" } : { code: 0, stdout: "", stderr: `${login}\n` });

const MARKER = "codexgarbagemarker";

/** The rendered object, read back; undefined for anything else, since a reader never throws. */
const readSettings = (settings: Record<string, unknown>): CodexSessionSettings | undefined => codexSessionSettingsSchema.safeParse(settings).data;

const sameRule = (a: DenyRule, b: DenyRule) => {
  if (a.kind === "command") return b.kind === "command" && a.pattern === b.pattern;
  if (a.kind === "reach") return b.kind === "reach" && a.what === b.what;
  return b.kind === a.kind && a.path === b.path;
};

/** Codex's options that take a value of their own, of those a session gets. */
const VALUED: ReadonlySet<string> = new Set(["--ask-for-approval", "--profile", "--model", "-c"]);

/** What Codex would take as the prompt: the one argument after the `--` that ends the options. */
function promptOf(argv: readonly string[]): string | undefined {
  let at = 1;
  while (argv[at]?.startsWith("-") === true && argv[at] !== "--") at += VALUED.has(argv[at] ?? "") ? 2 : 1;
  return argv[at] === "--" && argv.length === at + 2 ? argv[at + 1] : undefined;
}

const CWD = "/klyro-test/w";
const ROLLOUT = "/klyro-test/rollout.jsonl";
/** What every hook call of Codex 0.180.0 holds (codex-rs/hooks/src/schema.rs). */
const COMMON = { session_id: "0199-s", transcript_path: ROLLOUT, cwd: CWD, model: "gpt-x", permission_mode: "default" };
const hookSample = (hook: string, input: object, event: HookEvent) => ({ hook, stdin: JSON.stringify({ ...COMMON, ...input }), event });
/** A PreToolUse call at `guard-tool`, the one guard hook a session registers. */
const toolSample = (tool_name: string, tool_input: unknown, event: HookEvent) =>
  hookSample("guard-tool", {
    turn_id: "0199-t", hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "call-1", workspace_roots: [CWD], workspace_cwd: CWD, tool_target_is_remote: false,
  }, event);

const HOOK_SAMPLES: RuntimeWorld["hooks"]["samples"] = [
  toolSample("Bash", { command: "git status" }, { kind: "tool-call", tool: "shell", command: "git status", outsideSandbox: false, cwd: CWD, transcriptPath: ROLLOUT }),
  toolSample("apply_patch", { command: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Delete File: b\n*** End Patch" }, {
    kind: "tool-call", tool: "write", path: `${CWD}/src/a.ts`, morePaths: [`${CWD}/b`], cwd: CWD, transcriptPath: ROLLOUT,
  }),
  toolSample("request_user_input", { questions: [{ id: "q", header: "Which", question: "Which one?" }] }, {
    kind: "tool-call", tool: "ask-user", question: "Which one?", cwd: CWD, transcriptPath: ROLLOUT,
  }),
  toolSample("mcp__klyro__run", { command: "klyro worker push" }, { kind: "tool-call", tool: "allowed" }),
  // The guard refuses `unknown`, so a tool a later Codex adds does not run.
  toolSample("a_tool_klyro_does_not_know", { command: "ls" }, { kind: "tool-call", tool: "unknown" }),
  hookSample("session-start", { hook_event_name: "SessionStart", source: "resume" }, { kind: "start", source: "resume", transcriptPath: ROLLOUT }),
  hookSample("prompt", { turn_id: "0199-t", hook_event_name: "UserPromptSubmit", prompt: "go on" }, { kind: "prompt", text: "go on", transcriptPath: ROLLOUT }),
  hookSample("stop", { turn_id: "0199-t", hook_event_name: "Stop", stop_hook_active: true, last_assistant_message: "Done." }, {
    kind: "stop", lastMessage: "Done.", continued: true, transcriptPath: ROLLOUT,
  }),
  hookSample("session-end", { hook_event_name: "SessionEnd", reason: "other" }, { kind: "session-end", byOwner: false, reason: "other", transcriptPath: ROLLOUT }),
];

const PREFIX = "Klyro: ";
const denialSchema = z.strictObject({
  hookSpecificOutput: z.strictObject({ hookEventName: z.literal("PreToolUse"), permissionDecision: z.literal("deny"), permissionDecisionReason: z.string().startsWith(PREFIX) }),
});

/** The reason in a refusal as Codex takes it, which has no other key; undefined for any other output. */
function denied(output: string): string | undefined {
  let json: unknown;
  try {
    json = JSON.parse(output);
  } catch {
    return undefined;
  }
  return denialSchema.safeParse(json).data?.hookSpecificOutput.permissionDecisionReason.slice(PREFIX.length);
}

function world(): RuntimeWorld {
  const answer = (reply: string) => ({
    code: 0,
    stdout: [{ type: "thread.started" }, { type: "turn.started" }, { type: "item.completed", item: { type: "agent_message", text: reply } }, { type: "turn.completed" }]
      .map((event) => `${JSON.stringify(event)}\n`)
      .join(""),
    stderr: "",
  });
  return {
    runtime: codexRuntime("cx", { command: "codex" }),
    id: "cx",
    promptOf,
    hooks: { samples: HOOK_SAMPLES, guardHooks: ["guard-tool"], denied },
    screens: {
      typed: TYPED,
      empty: EMPTY,
      menu: { screen: plainScreen(APPROVE_COMMAND), options: [1, 2, 3] },
      boxMenu: APPROVE_COMMAND,
      running: BUSY,
      hidden: { screen: EMPTY, text: PLACEHOLDER },
      trust: { screen: TRUST_WORKTREE, folder: "/srv/remote/project/nested", home: "/home/owner", clone: "/srv/remote/project" },
    },
    answer,
    helperAnswer: (args, reply) => (args[0] === "sandbox" ? { code: 0, stdout: HELPER_ISOLATED, stderr: "" } : answer(reply)),
    probe: {
      ready: codexCli("Logged in using ChatGPT"),
      signedOut: codexCli("Not logged in"),
      garbage: { run: async () => ({ code: 0, stdout: `${MARKER} out`, stderr: `${MARKER} err` }), marker: MARKER },
    },
    security: {
      denies: (settings, rule) => readSettings(settings)?.rules?.some((known) => sameRule(known, rule)) ?? false,
      sandbox(settings) {
        const sandbox = readSettings(settings)?.sandbox;
        if (!sandbox) return null;
        return { hosts: sandbox.allowedHosts, writable: sandbox.writable, outside: sandbox.outsideCommands, failIfUnavailable: sandbox.failIfUnavailable };
      },
      ownMcpAddresses: (settings) => readSettings(settings)?.ownMcpAddresses ?? [],
    },
    transcripts: {
      async write(home, cwd, { input, output }) {
        const id = "01990000-0000-7000-8000-00000000000a";
        const folder = join(home, "codex-home", "sessions", "2026", "12", "10");
        const path = join(folder, `rollout-2026-12-10T12-00-00-${id}.jsonl`);
        const usage = { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output };
        const lines = [
          { type: "session_meta", payload: { session_id: id, id, cwd } },
          { type: "token_usage_record", payload: { thread_id: id, session_id: id, response_id: "resp-1", model: "gpt-x", usage, turn_token_usage: usage, thread_token_usage: usage } },
        ];
        await mkdir(folder, { recursive: true });
        await writeFile(path, lines.map((line) => `${JSON.stringify({ timestamp: "2026-12-10T12:00:00.000Z", ...line })}\n`).join(""));
        return { env: { KLYRO_STATE_DIR: home }, path, id };
      },
    },
  };
}

runtimeContract("the codex runtime", world);

it("a list that names a case the contract does not have throws", () => {
  expect(casesNamed(["screen", "ask"]).map((c) => c.name).sort()).toEqual(["ask", "screen"]);
  expect(() => casesNamed(["screen", "a renamed case"])).toThrow("the list names 2 cases, but the contract has none called a renamed case");
});

describe("the security policy with os-sandbox declared", () => {
  isolateEach();
  const policyCase = () => RUNTIME_CASES.find((c) => c.name === "security policy") ?? expect.fail("no security policy case");

  it("passes the contract, so the reader reads the sandbox part", async () => {
    expect(world().runtime.capabilities.has("os-sandbox")).toBe(true);
    await policyCase().run(world());
  });

  it("fails when the sandbox part is lost", async () => {
    const made = world();
    const { security } = made.runtime;
    const lossy = { ...security, render: (policy: Parameters<typeof security.render>[0]) => ({ ...security.render(policy), sandbox: null }) };
    await expect(policyCase().run({ ...made, runtime: { ...made.runtime, security: lossy } })).rejects.toThrow();
  });
});

describe("a runtime that declares helper-confinement", () => {
  isolateEach();
  it.each(["runHelper", "helperIsolation"] as const)("fails the contract without %s", async (member) => {
    const made = world();
    const { [member]: _left, ...runtime } = made.runtime;
    for (const name of ["capabilities match members", "confined helper"]) {
      const found = RUNTIME_CASES.find((c) => c.name === name) ?? expect.fail(name);
      await expect(found.run({ ...made, runtime }), name).rejects.toThrow(member);
    }
  });
});
