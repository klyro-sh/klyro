import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { resolvePaths } from "../src/paths.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import type { AgentRuntime, DenyRule, McpAddress, ProbeRun } from "../src/runtimes/types.js";
import { DIM_SCREEN, EMPTY_SCREEN, MENU_SCREEN, SUGGESTION, TYPED_SCREEN } from "./fixtures/claude-code/screens-2.1.346.js";
import { isolate, isolateEach, RUNTIME_CASES, runtimeContract, type RuntimeWorld, type SandboxReadBack } from "./runtime-contract.js";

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

const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});
const strings = (value: unknown): string[] | undefined => (Array.isArray(value) && value.every((v) => typeof v === "string") ? value : undefined);

/** Claude Code's options that take the next argument, whatever it starts with; the rest take none. */
const VALUE_FLAGS: ReadonlySet<string> = new Set(["--name", "--model", "--effort", "--permission-mode", "--plugin-dir", "--settings", "--append-system-prompt", "--resume", "--tools", "--output-format"]);
const BARE_FLAGS: ReadonlySet<string> = new Set(["-p", "--safe-mode", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]);

/** The one positional argument of a `claude` command line; undefined when there is none, more than one, or an unknown option. */
function claudePromptOf(argv: readonly string[]): string | undefined {
  const args = (strings(argv) ?? []).slice(1);
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (VALUE_FLAGS.has(arg)) i += 1;
    else if (arg.startsWith("-")) {
      if (!BARE_FLAGS.has(arg)) return undefined;
    } else positional.push(arg);
  }
  return positional.length === 1 ? positional[0] : undefined;
}

/** The reason in a PreToolUse denial, without the adapter's `Klyro: `. */
function claudeDenied(output: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return undefined;
  }
  const { hookEventName, permissionDecision, permissionDecisionReason: reason } = record(record(parsed).hookSpecificOutput);
  if (hookEventName !== "PreToolUse" || permissionDecision !== "deny" || typeof reason !== "string") return undefined;
  return reason.replace(/^Klyro: /, "");
}

/** The tools Claude Code loses to each `reach` rule. */
const CLAUDE_REACH = {
  web: ["WebFetch", "WebSearch", "Monitor"],
  connectors: ["mcp__*", "ListMcpResourcesTool", "ReadMcpResourceTool", "McpEvents", "ReadMcpResourceDirTool"],
} as const;

/** Whether Claude Code's settings hold the rule: `//` marks an absolute path. */
function claudeDenies(settings: Record<string, unknown>, rule: DenyRule): boolean {
  const deny = strings(record(record(settings).permissions).deny) ?? [];
  if (rule.kind === "command") return deny.includes(`Bash(${rule.pattern})`);
  if (rule.kind === "reach") return CLAUDE_REACH[rule.what].every((tool) => deny.includes(tool));
  return deny.includes(`${rule.kind === "read" ? "Read" : "Edit"}(${rule.path.startsWith("/") ? "/" : ""}${rule.path})`);
}

/** Claude Code's sandbox block; null for none, and for one a command may leave or that asks for other hosts instead of refusing them. */
function claudeSandbox(settings: Record<string, unknown>): SandboxReadBack | null {
  const sandbox = record(record(settings).sandbox);
  const network = record(sandbox.network);
  if (sandbox.enabled !== true || sandbox.allowUnsandboxedCommands !== false || network.strictAllowlist !== true) return null;
  const hosts = strings(network.allowedDomains);
  const writable = strings(record(sandbox.filesystem).allowWrite);
  const outside = strings(sandbox.excludedCommands);
  const { failIfUnavailable } = sandbox;
  if (hosts === undefined || writable === undefined || outside === undefined || typeof failIfUnavailable !== "boolean") return null;
  return { hosts, writable, outside, failIfUnavailable };
}

/** The addresses in Claude Code's `deniedMcpServers`; an entry in any other form is left out. */
function claudeMcpAddresses(settings: Record<string, unknown>): McpAddress[] {
  const { deniedMcpServers: denied } = record(settings);
  return (Array.isArray(denied) ? denied : []).flatMap((entry): McpAddress[] => {
    const url = String(record(entry).serverUrl);
    const port = /^\*:\/\/localhost:(\d+)\/\*$/.exec(url)?.[1];
    if (port !== undefined) return [{ kind: "localhost", port: Number(port) }];
    const [, domain, path] = /^\*:\/\/\*\.([^/:*]+)(\/[^*]+)$/.exec(url) ?? [];
    return domain !== undefined && path !== undefined ? [{ kind: "domain", domain, path }] : [];
  });
}

const claudeCli =
  (loggedIn: boolean): ProbeRun =>
  async (_program, args) => ({ code: 0, stdout: args[0] === "--version" ? "99.0.0 (Claude Code)\n" : `${JSON.stringify({ loggedIn })}\n`, stderr: "" });

const MARKER = "klyrogarbagemarker";
const TRUST_SCREEN = readFileSync(join(import.meta.dirname, "fixtures", "claude-code", "trust-prompt-2.1.346.txt"), "utf8");
const at = { cwd: "/w", transcript_path: "/t.jsonl" };
const seen = { cwd: "/w", transcriptPath: "/t.jsonl" };
const transcriptPath = "/t.jsonl";

/** A `claude-code` runtime with what only Claude Code's own formats say. */
function claudeWorld(runtime: AgentRuntime, id: string = runtime.id): RuntimeWorld {
  return {
    runtime,
    id,
    promptOf: claudePromptOf,
    hooks: {
      samples: [
        { hook: "session-start", stdin: JSON.stringify({ ...at, source: "resume" }), event: { kind: "start", source: "resume", transcriptPath } },
        { hook: "prompt", stdin: JSON.stringify({ ...at, prompt: "hi" }), event: { kind: "prompt", text: "hi", transcriptPath } },
        {
          hook: "notification",
          stdin: JSON.stringify({ ...at, notification_type: "permission_prompt", message: "may I" }),
          event: { kind: "notification", need: "permission", message: "may I", transcriptPath },
        },
        { hook: "stop", stdin: JSON.stringify(at), event: { kind: "stop", transcriptPath } },
        { hook: "stop-failure", stdin: JSON.stringify({ ...at, error: "rate_limit" }), event: { kind: "stop-failure", error: "rate_limit", fromHelper: false, transcriptPath } },
        { hook: "session-end", stdin: JSON.stringify({ ...at, reason: "logout" }), event: { kind: "session-end", byOwner: true, reason: "logout", transcriptPath } },
        {
          hook: "guard-bash",
          stdin: JSON.stringify({ ...at, tool_name: "Bash", tool_input: { command: "ls", dangerouslyDisableSandbox: true } }),
          event: { kind: "tool-call", tool: "shell", command: "ls", outsideSandbox: true, ...seen },
        },
        { hook: "guard-file", stdin: JSON.stringify({ ...at, tool_name: "Read", tool_input: { file_path: "/w/a" } }), event: { kind: "tool-call", tool: "read", path: "/w/a", ...seen } },
        { hook: "guard-file", stdin: JSON.stringify({ ...at, tool_name: "Write", tool_input: { file_path: "/w/a" } }), event: { kind: "tool-call", tool: "write", path: "/w/a", ...seen } },
        { hook: "guard-helper", stdin: JSON.stringify({ ...at, tool_name: "Grep", tool_input: { pattern: "x", path: "/w" } }), event: { kind: "tool-call", tool: "read", path: "/w", ...seen } },
        { hook: "ask", stdin: JSON.stringify({ ...at, tool_input: { questions: [{ question: "Which?" }] } }), event: { kind: "tool-call", tool: "ask-user", question: "Which?", ...seen } },
      ],
      // The ask hook refuses too: a worker or an away session never asks in chat.
      guardHooks: ["guard-bash", "guard-file", "guard-helper", "ask"],
      denied: claudeDenied,
    },
    screens: {
      typed: TYPED_SCREEN,
      empty: EMPTY_SCREEN,
      menu: { screen: "Pick one\n❯ 1. Yes\n  2. No\nEnter to confirm", options: [1, 2] },
      boxMenu: MENU_SCREEN,
      running: "All done.\n",
      hidden: { screen: DIM_SCREEN, text: SUGGESTION },
      trust: { screen: TRUST_SCREEN, folder: "/tmp/klyro-trust-fixture", home: "/home/owner" },
    },
    answer: (reply) => ({ code: 0, stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: reply }), stderr: "" }),
    probe: {
      ready: claudeCli(true),
      signedOut: claudeCli(false),
      garbage: { run: async () => ({ code: 0, stdout: `${MARKER} out`, stderr: `${MARKER} err` }), marker: MARKER },
    },
    security: { denies: claudeDenies, sandbox: claudeSandbox, ownMcpAddresses: claudeMcpAddresses },
    transcripts: {
      async write(homeDir, cwd, { input, output }) {
        const id = randomUUID();
        const folder = join(homeDir, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
        const path = join(folder, `${id}.jsonl`);
        const line = { cwd, sessionId: id, timestamp: "2026-12-10T12:00:00.000Z" };
        const lines = [
          { ...line, type: "user", message: { content: "hello" } },
          { ...line, type: "assistant", requestId: "req-1", message: { id: "msg-1", content: [{ type: "text", text: "hi" }], usage: { input_tokens: input, output_tokens: output } } },
        ];
        await mkdir(folder, { recursive: true });
        await writeFile(path, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
        return { env: {}, path, id };
      },
    },
  };
}

const claudeCode = (): AgentRuntime => resolveRuntime(parseConfig({}), "claude-code");
const second = (): AgentRuntime => resolveRuntime(parseConfig({ runtimes: { second: { kind: "claude-code", command: "/opt/second/claude", plugin: false } } }), "second");

/** A runtime that declares nothing, and a world with none of the optional parts. */
function bareWorld(): RuntimeWorld {
  const { resumeArgs: _resumeArgs, transcripts: _transcripts, ...rest } = claudeCode();
  const runtime: AgentRuntime = { ...rest, capabilities: new Set(), probe: async (run) => ({ ...(await rest.probe(run)), signedIn: null }) };
  const { transcripts: _worldTranscripts, ...world } = claudeWorld(runtime);
  return {
    ...world,
    hooks: { ...world.hooks, guardHooks: [] },
    screens: { ...world.screens, hidden: null, trust: null },
    probe: { ...world.probe, signedOut: null },
  };
}

/** One way to break a working runtime, and the case that must notice. */
interface Broken {
  readonly fails: string;
  readonly broken: string;
  make(runtime: AgentRuntime): AgentRuntime;
}

const BROKEN: readonly Broken[] = [
  {
    fails: "identity",
    broken: "the catalog repeats an effort level",
    make: (r) => ({ ...r, catalog: { ...r.catalog, effortLevels: [...r.catalog.effortLevels, ...r.catalog.effortLevels.slice(0, 1)] } }),
  },
  {
    fails: "capabilities match members",
    broken: "resume is not declared but resumeArgs is there",
    make: (r) => ({ ...r, capabilities: new Set([...r.capabilities].filter((c) => c !== "resume")) }),
  },
  {
    fails: "launch argv round trip",
    broken: "parseLaunchArgs drops appendSystemPrompt",
    make: (r) => ({
      ...r,
      parseLaunchArgs: (argv) => {
        const parsed = r.parseLaunchArgs(argv);
        return parsed === undefined ? undefined : { ...parsed, appendSystemPrompt: null };
      },
    }),
  },
  {
    fails: "confined launch",
    broken: "launchArgs drops confined",
    make: (r) => ({ ...r, launchArgs: (input) => r.launchArgs({ ...input, confined: false }) }),
  },
  {
    fails: "confined launch",
    broken: "launchArgs refuses it without naming the role",
    make: (r) => ({
      ...r,
      launchArgs: (input) => {
        if (input.confined) throw new Error("no");
        return r.launchArgs(input);
      },
    }),
  },
  {
    fails: "foreign argv",
    broken: "parseLaunchArgs ignores an unknown flag pair",
    make: (r) => ({
      ...r,
      parseLaunchArgs: (argv) => {
        const unknown = argv.indexOf("--klyro-unknown");
        return r.parseLaunchArgs(unknown < 0 ? argv : argv.toSpliced(unknown, 2));
      },
    }),
  },
  { fails: "prompt stays a prompt", broken: "promptArgs passes the prompt alone", make: (r) => ({ ...r, promptArgs: (prompt) => [prompt] }) },
  { fails: "prompt stays a prompt", broken: "promptArgs splits on spaces", make: (r) => ({ ...r, promptArgs: (prompt) => ["--", ...prompt.split(" ")] }) },
  {
    fails: "resume argv",
    broken: "resumeArgs drops the settings file",
    make: (r) => ({ ...r, resumeArgs: (argv, id) => [...argv.toSpliced(argv.indexOf("--settings"), 2), "--resume", id] }),
  },
  {
    fails: "resume argv",
    broken: "resumeArgs pushes onto its input",
    make: (r) => ({
      ...r,
      resumeArgs: (argv, id) => {
        const given = argv as string[];
        given.push("--resume", id);
        return [...given];
      },
    }),
  },
  {
    fails: "ask",
    broken: "ask adds an env value to its error",
    make: (r) => ({
      ...r,
      ask: async (run, input) => {
        const result = await r.ask(run, input);
        return result.ok ? result : { ok: false, error: `${result.error} (${Object.values(input.env)[0]})` };
      },
    }),
  },
  {
    fails: "ask",
    broken: "ask moves the prompt from standard input to the argv, where it can be an option",
    make: (r) => ({ ...r, ask: (run, input) => r.ask((program, args, { input: prompt = "", ...options } = {}) => run(program, [...args, prompt], options), input) }),
  },
  {
    fails: "hook events",
    broken: "event throws on empty input",
    make: (r) => ({
      ...r,
      hooks: {
        ...r.hooks,
        event: (hook, stdin) => {
          if (stdin === "") throw new SyntaxError("Unexpected end of JSON input");
          return r.hooks.event(hook, stdin);
        },
      },
    }),
  },
  {
    fails: "hook events",
    broken: "event gives nothing for an unreadable guard call",
    make: (r) => ({ ...r, hooks: { ...r.hooks, event: (hook, stdin) => (hook.startsWith("guard-") && !stdin.startsWith("{") ? undefined : r.hooks.event(hook, stdin)) } }),
  },
  {
    fails: "hook replies",
    broken: "a deny prints nothing",
    make: (r) => ({ ...r, hooks: { ...r.hooks, reply: (hook, reply) => (reply.kind === "deny" ? "" : r.hooks.reply(hook, reply)) } }),
  },
  { fails: "screen", broken: "boxFound finds a box on every screen", make: (r) => ({ ...r, screen: { ...r.screen, boxFound: () => true } }) },
  { fails: "screen", broken: "typedText never finds text", make: (r) => ({ ...r, screen: { ...r.screen, typedText: () => undefined } }) },
  { fails: "screen", broken: "peek shows the screen as it is", make: (r) => ({ ...r, screen: { ...r.screen, peek: (screen) => screen } }) },
  { fails: "trust prompt", broken: "read finds no problem", make: (r) => ({ ...r, screen: { ...r.screen, trust: { ...r.screen.trust, read: () => [] } } }) },
  { fails: "trust prompt", broken: "the cursor starts on the other option", make: (r) => ({ ...r, screen: { ...r.screen, trust: { ...r.screen.trust, startsOn: "trust" } } }) },
  { fails: "trust prompt", broken: "it names no project settings", make: (r) => ({ ...r, screen: { ...r.screen, trust: { ...r.screen.trust, projectConfig: [] } } }) },
  { fails: "trust prompt", broken: "its project settings leave the folder", make: (r) => ({ ...r, screen: { ...r.screen, trust: { ...r.screen.trust, projectConfig: ["../x"] } } }) },
  {
    fails: "security policy",
    broken: "render drops the last deny rule",
    make: (r) => ({ ...r, security: { ...r.security, render: (policy) => r.security.render({ ...policy, rules: policy.rules?.slice(0, -1) ?? null }) } }),
  },
  ...(["web", "connectors"] as const).map((what): Broken => ({
    fails: "security policy",
    broken: `render leaves out the reach rule for ${what} without a word`,
    make: (r) => ({
      ...r,
      security: { ...r.security, render: (policy) => r.security.render({ ...policy, rules: policy.rules?.filter((rule) => rule.kind !== "reach" || rule.what !== what) ?? null }) },
    }),
  })),
  {
    fails: "security policy",
    broken: "render leaves out a worker's sandbox",
    make: (r) => ({
      ...r,
      // A sandbox without rules still throws, so only the missing sandbox can fail the case.
      security: { ...r.security, render: (policy) => r.security.render(policy.rules === null ? policy : { ...policy, sandbox: null }) },
    }),
  },
  {
    fails: "security policy",
    broken: "render fixes failIfUnavailable",
    make: (r) => ({
      ...r,
      security: { ...r.security, render: (policy) => r.security.render(policy.sandbox === null ? policy : { ...policy, sandbox: { ...policy.sandbox, failIfUnavailable: false } }) },
    }),
  },
  {
    fails: "security policy",
    broken: "render ignores a sandbox without rules",
    make: (r) => ({ ...r, security: { ...r.security, render: (policy) => r.security.render(policy.rules === null ? { ...policy, sandbox: null } : policy) } }),
  },
  ...[0, 1].map((left): Broken => ({
    fails: "security policy",
    broken: `render leaves out Klyro's own MCP address ${left + 1}`,
    make: (r) => ({
      ...r,
      security: { ...r.security, render: (policy) => r.security.render({ ...policy, ownMcpAddresses: policy.ownMcpAddresses.toSpliced(left, 1) }) },
    }),
  })),
  {
    fails: "security policy",
    broken: "render leaves out Klyro's own MCP addresses without rules",
    make: (r) => ({
      ...r,
      security: { ...r.security, render: (policy) => r.security.render(policy.rules === null ? { ...policy, ownMcpAddresses: [] } : policy) },
    }),
  },
  {
    fails: "credential files",
    broken: "a credential file no deny rule covers",
    make: (r) => ({ ...r, security: { ...r.security, credentialPaths: [...r.security.credentialPaths, "~/.klyro-contract/token"] } }),
  },
  {
    fails: "probe",
    broken: "probe copies the CLI's text into version",
    make: (r) => ({ ...r, probe: async (run) => ({ ...(await r.probe(run)), version: (await run(r.command, ["--version"])).stdout || null }) }),
  },
  {
    fails: "ask isolation",
    broken: "askIsolation passes without a check",
    make: (r) => ({ ...r, askIsolation: async () => ({ status: "ok", detail: "isolated" }) }),
  },
  {
    fails: "ask isolation",
    broken: "askIsolation leaves a file in the state folder",
    make: (r) => ({
      ...r,
      askIsolation: async (_run, _env, { stateDir }) => {
        await writeFile(join(stateDir, "left"), "");
        return { status: "fail", detail: "no" };
      },
    }),
  },
  {
    fails: "ask",
    broken: "ask leaves a file in the runtime's state folder",
    make: (r) => ({
      ...r,
      ask: async (run, input) => {
        await writeFile(join(resolvePaths().stateDir, "left"), "");
        return r.ask(run, input);
      },
    }),
  },
  {
    fails: "delivery",
    broken: "plan writes into the state folder",
    make: (r) => ({
      ...r,
      delivery: {
        ...r.delivery,
        plan: async (input) => {
          await writeFile(join((await input()).stateDir, "planned"), "");
          return r.delivery.plan(input);
        },
      },
    }),
  },
  {
    fails: "delivery",
    broken: "prepare leaves out the owner's addition",
    make: (r) => ({
      ...r,
      delivery: {
        ...r.delivery,
        prepare: async (input, options) => {
          const prepared = await r.delivery.prepare(input, options);
          const { agents, overrides } = await input();
          for (const { name, file } of agents) {
            const additions = overrides.get(name)?.additions;
            if (additions === undefined || prepared.pluginDir === null) continue;
            const path = join(prepared.pluginDir, "agents", file);
            await writeFile(path, (await readFile(path, "utf8")).replaceAll(additions, ""));
          }
          return prepared;
        },
      },
    }),
  },
  {
    fails: "confined helper",
    broken: "helper-confinement is declared without its isolation check",
    make: (r) => ({ ...r, capabilities: new Set([...r.capabilities, "helper-confinement"]) }),
  },
  {
    fails: "session environment",
    broken: "sessionEnv depends on what a start created",
    make: (r) => ({ ...r, sessionEnv: (stateDir) => ({ MADE_UP: String(existsSync(stateDir)) }) }),
  },
  {
    fails: "session environment",
    broken: "sessionEnv hides PATH in a longer name",
    make: (r) => ({ ...r, sessionEnv: () => ({ "PATH=/x:": "x" }) }),
  },
  ...["KLYRO_ROLE", "PATH", "HOME", "COMPOSE_PROJECT_NAME"].map((name): Broken => ({
    fails: "session environment",
    broken: `sessionEnv takes over ${name}`,
    make: (r) => ({ ...r, sessionEnv: () => ({ [name]: "x" }) }),
  })),
  {
    fails: "transcripts",
    broken: "usageLines finds no line",
    make: (r) => ({
      ...r,
      transcripts: (env, homeDir) => ({ ...(r.transcripts?.(env, homeDir) ?? expect.fail("no transcripts")), usageLines: () => [] }),
    }),
  },
];

runtimeContract("claude-code", () => claudeWorld(claudeCode(), "claude-code"));
runtimeContract("a second claude-code runtime, with another command and no plugin", () => claudeWorld(second(), "second"));
runtimeContract("a runtime without any capability", bareWorld);

describe("a broken runtime fails its case", () => {
  isolateEach();
  for (const { fails, broken, make } of BROKEN) {
    it(`${broken}: "${fails}" fails`, async () => {
      const c = RUNTIME_CASES.find((x) => x.name === fails);
      if (c === undefined) throw new Error(`no case ${fails}`);
      await expect(c.run(claudeWorld(make(claudeCode())))).rejects.toMatchObject({ name: "AssertionError" });
      await expect(c.run(claudeWorld(claudeCode()))).resolves.toBeUndefined();
    });
  }

  it("a world without a reader for the MCP addresses: \"security policy\" fails", async () => {
    const world = claudeWorld(claudeCode());
    const { ownMcpAddresses: _reader, ...security } = world.security;
    const c = RUNTIME_CASES.find((x) => x.name === "security policy");
    await expect(c?.run({ ...world, security })).rejects.toThrow("no reader for the MCP addresses");
  });

  it("covers every case, each with its own name", () => {
    const names = RUNTIME_CASES.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((name) => !BROKEN.some((b) => b.fails === name))).toEqual([]);
  });
});

describe("the isolation of a case", () => {
  const attempts: ReadonlyArray<readonly [what: string, attempt: () => unknown, escape: string]> = [
    ["a process", () => execFile("true"), "called execFile"],
    ["a network call", () => fetch("https://klyro-contract.example"), "called fetch"],
    ["a file in the home folder", () => writeFile(join(homedir(), "stray"), ""), "left stray in HOME"],
    ["a file in the temporary folder", () => writeFile(join(tmpdir(), "stray"), ""), "left stray in TMPDIR"],
  ];
  for (const [what, attempt, escape] of attempts) {
    it(`finds ${what}, also when the error is swallowed`, async () => {
      const before = { home: homedir(), temp: tmpdir() };
      const isolation = await isolate();
      try {
        expect(await isolation.escapes()).toEqual([]);
        await (async () => attempt())().catch(() => undefined);
        expect(await isolation.escapes()).toEqual([escape]);
      } finally {
        await isolation.stop();
      }
      expect({ home: homedir(), temp: tmpdir() }).toEqual(before);
    });
  }
});
