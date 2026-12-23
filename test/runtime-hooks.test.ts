import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { runGuardHook } from "../src/plugin/guard-hook.js";
import { CLAUDE_CODE_HOOKS, claudeApiError } from "../src/runtimes/claude-code/hooks.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import type { ToolCall } from "../src/runtimes/types.js";
import { deriveActivity, notificationNeed, readActivity, recordActivity, type ActivityRecord } from "../src/sessions/activity.js";
import { endedOnPurpose } from "../src/sessions/restore.js";
import { runActivityHook } from "../src/plugin/activity-hook.js";

const { event, reply } = CLAUDE_CODE_HOOKS;
const HOOKS = ["session-start", "prompt", "notification", "stop", "stop-failure", "session-end", "guard-bash", "guard-file", "ask"];

describe("Claude Code's hook adapter: events", () => {
  it("reads a Bash guard call", () => {
    expect(event("guard-bash", '{"tool_input":{"command":"ls","dangerouslyDisableSandbox":true},"cwd":"/w"}')).toEqual({
      kind: "tool-call",
      tool: "shell",
      command: "ls",
      outsideSandbox: true,
      cwd: "/w",
    });
    expect(event("guard-bash", '{"tool_input":{"command":5}}')).toEqual({ kind: "tool-call", tool: "shell", command: "", outsideSandbox: false });
  });

  it("types each tool's own input, so an adapter cannot leave out a shell command or a question", () => {
    // @ts-expect-error a shell call needs its command and outsideSandbox
    const shell: ToolCall = { kind: "tool-call", tool: "shell" };
    // @ts-expect-error an ask-user call needs its question
    const ask: ToolCall = { kind: "tool-call", tool: "ask-user" };
    const read: ToolCall = { kind: "tool-call", tool: "read" };
    expect([shell.tool, ask.tool, read.tool]).toEqual(["shell", "ask-user", "read"]);
  });

  it("reads a file guard call as a read or a write, with the guard's path rule", () => {
    expect(event("guard-file", '{"tool_name":"Read","tool_input":{"file_path":"/x"}}')).toMatchObject({ kind: "tool-call", tool: "read", path: "/x" });
    expect(event("guard-file", '{"tool_name":"Edit","tool_input":{"notebook_path":"/n"}}')).toMatchObject({ kind: "tool-call", tool: "write", path: "/n" });
    // A non-string file_path hides notebook_path, as the guard always read it.
    expect(event("guard-file", '{"tool_name":"Edit","tool_input":{"file_path":5,"notebook_path":"/n"}}')).not.toHaveProperty("path");
    // Any tool other than Read is a write, so the file guard still runs on it.
    expect(event("guard-file", '{"tool_input":{"file_path":"/x"}}')).toMatchObject({ tool: "write", path: "/x" });
  });

  it("maps each notification type to its need", () => {
    const need = (type?: string) => event("notification", JSON.stringify(type !== undefined ? { notification_type: type } : {}));
    expect(need("permission_prompt")).toEqual({ kind: "notification", need: "permission" });
    for (const type of ["elicitation_dialog", "elicitation_url_dialog", "agent_needs_input"]) expect(need(type)).toEqual({ kind: "notification", need: "input" });
    expect(need("idle_prompt")).toEqual({ kind: "notification", need: "idle" });
    expect(need("other_thing")).toEqual({ kind: "notification", need: "other" });
    expect(need("toString")).toEqual({ kind: "notification", need: "other" });
    expect(need()).toEqual({ kind: "notification", need: "other" });
    expect(event("notification", '{"notification_type":"idle_prompt","message":"m","transcript_path":"/t"}')).toEqual({
      kind: "notification",
      need: "idle",
      message: "m",
      transcriptPath: "/t",
    });
  });

  it("says whether the owner ended the session", () => {
    expect(event("session-end", '{"reason":"logout"}')).toEqual({ kind: "session-end", byOwner: true, reason: "logout" });
    expect(event("session-end", '{"reason":"prompt_input_exit"}')).toMatchObject({ byOwner: true });
    expect(event("session-end", '{"reason":"other"}')).toEqual({ kind: "session-end", byOwner: false, reason: "other" });
    expect(event("session-end", "{}")).toEqual({ kind: "session-end", byOwner: false });
  });

  it("reads an API error in Klyro's words, and a helper's", () => {
    expect(event("stop-failure", '{"error":"rate_limit","agent_id":"a1"}')).toEqual({ kind: "stop-failure", error: "rate_limit", fromHelper: true });
    expect(event("stop-failure", '{"error":"nope"}')).toEqual({ kind: "stop-failure", error: "other", fromHelper: false });
    expect(event("stop-failure", "{}")).toEqual({ kind: "stop-failure", error: "unknown", fromHelper: false });
    expect(claudeApiError(3)).toBe("unknown");
  });

  it("reads the first question an AskUserQuestion call asks", () => {
    const input = { tool_input: { questions: [{ question: "Which cache?" }, { question: "Second?" }] }, cwd: "/w" };
    expect(event("ask", JSON.stringify(input))).toEqual({ kind: "tool-call", tool: "ask-user", question: "Which cache?", cwd: "/w" });
    expect(event("ask", '{"tool_input":{"questions":"no"}}')).toEqual({ kind: "tool-call", tool: "ask-user", question: "" });
  });

  it("keeps a start's source only when Claude Code sends it, and a prompt's text", () => {
    expect(event("session-start", '{"source":"compact","transcript_path":"/t"}')).toEqual({ kind: "start", source: "compact", transcriptPath: "/t" });
    expect(event("session-start", '{"source":"reboot"}')).toEqual({ kind: "start" });
    expect(event("prompt", '{"prompt":"go on"}')).toEqual({ kind: "prompt", text: "go on" });
    expect(event("prompt", '{"prompt":1}')).toEqual({ kind: "prompt", text: "" });
    expect(event("stop", '{"transcript_path":7}')).toEqual({ kind: "stop" });
    expect(event("unknown-hook", "{}")).toBeUndefined();
  });

  it("never throws on unreadable input, and reads it as empty", () => {
    for (const hook of HOOKS) {
      for (const stdin of ["not json", "[1]", "null", '"s"', ""]) {
        expect(() => event(hook, stdin), `${hook} ${stdin}`).not.toThrow();
        expect(event(hook, stdin), `${hook} ${stdin}`).toEqual(event(hook, "{}"));
      }
    }
  });
});

describe("Claude Code's hook adapter: replies", () => {
  it("writes a deny byte for byte as the guard always has, for any hook", () => {
    const expected = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Klyro: r"}}';
    for (const hook of [...HOOKS, "anything"]) expect(reply(hook, { kind: "deny", reason: "r" })).toBe(expected);
  });

  it("writes context for a start or a prompt, and nothing elsewhere", () => {
    expect(reply("session-start", { kind: "context", text: "t" })).toBe('{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"t"}}');
    expect(reply("prompt", { kind: "context", text: "t" })).toBe('{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"t"}}');
    expect(reply("guard-bash", { kind: "context", text: "t" })).toBe("");
    expect(reply("constructor", { kind: "context", text: "t" })).toBe("");
    expect(reply("stop", { kind: "go-on", reason: "r" })).toBe('{"decision":"block","reason":"r"}');
    expect(reply("prompt", { kind: "go-on", reason: "r" })).toBe("");
    for (const hook of HOOKS) expect(reply(hook, { kind: "none" })).toBe("");
  });

  it("is the claude-code runtime's adapter", () => {
    expect(resolveRuntime(parseConfig({}), "claude-code").hooks).toBe(CLAUDE_CODE_HOOKS);
  });

  it("loads no config: the adapter imports only the runtime's types and Klyro's API error words", async () => {
    const source = await readFile(join(import.meta.dirname, "..", "src", "runtimes", "claude-code", "hooks.ts"), "utf8");
    const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]).sort();
    expect(imports).toEqual(["../../sessions/api-errors.js", "../types.js"]);
  });

  it("keeps the config and the CLI out of every module the guard and the fast hooks load", async () => {
    const SRC = join(import.meta.dirname, "..", "src");
    const seen = new Set<string>();
    const walk = async (file: string): Promise<void> => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = await readFile(join(SRC, file), "utf8");
      // Static imports and re-exports, and dynamic import("..."): every relative module the file can load.
      for (const [, spec] of source.matchAll(/(?:from|import)\s*\(?\s*"(\.[^"]+)\.js"/g)) {
        const target = posix.normalize(posix.join(posix.dirname(file), `${spec}.ts`));
        if (await stat(join(SRC, target)).catch(() => undefined)) await walk(target);
      }
    };
    await walk("plugin/guard-hook.ts");
    await walk("plugin/fast-hooks.ts");
    for (const loaded of ["runtimes/claude-code/hooks.ts", "runtimes/hook-adapters.ts", "runtimes/codex/hooks.ts"]) expect(seen.has(loaded), loaded).toBe(true);
    for (const forbidden of ["config.ts", "runtimes/index.ts", "cli.ts", "context.ts"]) expect(seen.has(forbidden), forbidden).toBe(false);
  });

  it("gives the guard the same output without a runtime kind and with claude-code, and still allows what it cannot read", async () => {
    const env = { KLYRO_ROLE: "worker", KLYRO_ROOT: "/klyro-test/w" };
    const run = (hook: string, stdin: string, ...kind: string[]) => runGuardHook(hook, env, stdin, "/klyro-test/s", "/klyro-test/c", Date.now, undefined, undefined, ...kind);
    const outputs: string[] = [];
    for (const [hook, stdin] of [
      ["guard-bash", '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 1"}}'],
      ["guard-bash", '{"tool_name":"Bash","tool_input":{"command":"ls"}}'],
      ["guard-file", '{"tool_name":"Write","tool_input":{"file_path":"/x/.ssh/id"}}'],
      ["guard-bash", "not json"],
      ["guard-file", "not json"],
    ] as const) {
      const output = await run(hook, stdin);
      expect(await run(hook, stdin, "claude-code"), stdin).toBe(output);
      outputs.push(output);
    }
    const deny = expect.stringMatching(/"permissionDecision":"deny"/);
    expect(outputs).toEqual([deny, "", deny, "", ""]);
  });

  it("still denies with a config file that does not parse", async () => {
    const configDir = await mkdtemp(join(tmpdir(), "klyro-hooks-"));
    try {
      await writeFile(join(configDir, "config.json"), "{ not json");
      const output = await runGuardHook("guard-bash", { KLYRO_ROLE: "worker" }, JSON.stringify({ tool_input: { command: "gh pr merge 1" } }), join(configDir, "s"), configDir);
      expect(output).toMatch(/"permissionDecision":"deny"/);
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  });
});

describe("notification needs on disk", () => {
  const T0 = Date.parse("2026-12-10T12:00:00.000Z");
  const MIN = 60_000;
  const base = { tmux: "running" as const, startedAt: T0 - 60 * MIN, transcriptAt: T0 - MIN, now: T0 };
  const state = (notificationType: string) => {
    const record: ActivityRecord = { event: "notification", at: new Date(T0 - MIN).toISOString(), notificationType };
    return deriveActivity({ ...base, record });
  };

  it("reads a need as it is and an old Claude Code type through its mapping", () => {
    expect(notificationNeed("permission")).toBe("permission");
    expect(notificationNeed("permission_prompt")).toBe("permission");
    expect(notificationNeed("elicitation_url_dialog")).toBe("input");
    expect(notificationNeed("agent_needs_input")).toBe("input");
    expect(notificationNeed("idle_prompt")).toBe("idle");
    expect(notificationNeed("auth_success")).toBe("other");
    expect(notificationNeed("hasOwnProperty")).toBe("other");
    expect(notificationNeed(undefined)).toBe("other");
  });

  it("gives an old record and a new one the same state", () => {
    for (const [old, need] of [
      ["idle_prompt", "idle"],
      ["permission_prompt", "permission"],
      ["elicitation_dialog", "input"],
    ] as const) {
      expect(state(old), old).toEqual(state(need));
    }
    expect(state("elicitation_url_dialog").state).toBe("waiting-input");
    expect(state("agent_needs_input").state).toBe("waiting-input");
    expect(state("idle").state).toBe("idle");
    expect(deriveActivity({ ...base, tmux: "needs-attention", record: { event: "notification", at: new Date(T0 - MIN).toISOString(), notificationType: "permission" } }).state).toBe(
      "waiting-permission",
    );
  });
});

describe("ended on purpose", () => {
  const startedAt = "2026-12-10T12:00:00.000Z";
  const at = "2026-12-10T12:05:00.000Z";

  it("takes the record's own mark over its reason", () => {
    expect(endedOnPurpose({ event: "session-end", at, message: "other", endedByOwner: true }, startedAt)).toBe(true);
    expect(endedOnPurpose({ event: "session-end", at, message: "logout", endedByOwner: false }, startedAt)).toBe(false);
    expect(endedOnPurpose({ event: "session-end", at: "2026-12-10T11:59:00.000Z", endedByOwner: true }, startedAt)).toBe(false);
  });

  it("marks a session end the owner chose when the hook records it", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "klyro-hooks-"));
    try {
      const clock = { now: () => Date.parse(at), sleep: async () => undefined };
      await runActivityHook("session-end", { KLYRO_SESSION: "s" }, '{"reason":"prompt_input_exit"}', stateDir, clock);
      expect(await readActivity(stateDir, "s")).toMatchObject({ event: "session-end", message: "prompt_input_exit", endedByOwner: true });
      await runActivityHook("session-end", { KLYRO_SESSION: "s" }, '{"reason":"other"}', stateDir, clock);
      expect(await readActivity(stateDir, "s")).toMatchObject({ event: "session-end", message: "other", endedByOwner: false });
      // A record of another kind carries no mark.
      await recordActivity(stateDir, "s", { event: "stop", endedByOwner: true }, Date.parse(at));
      expect(await readActivity(stateDir, "s")).not.toHaveProperty("endedByOwner");
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});
