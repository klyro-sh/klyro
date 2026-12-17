import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import type { RunOptions } from "../src/exec.js";
import { INHERITED_ENV_PREFIXES, type LaunchInput, resolveRuntime } from "../src/runtimes/index.js";

/** Claude Code's command lines behind the runtime seam (src/runtimes/claude-code/argv.ts). */
const runtime = (raw: Record<string, unknown> = {}) => resolveRuntime(parseConfig({ timeZone: "UTC", ...raw }), "claude-code");

const full: LaunchInput = {
  name: "klyro-worker-o-r-1",
  model: "opus",
  effort: "high",
  settingsFile: "/s/settings.json",
  pluginDir: "/opt/klyro/plugin",
  appendSystemPrompt: "-- the owner's additions",
};
const bare: LaunchInput = { name: "klyro-manager-o-r-1", model: null, effort: null, settingsFile: "/s/m.json", pluginDir: null, appendSystemPrompt: null };

describe("claude-code launchArgs and parseLaunchArgs", () => {
  it("builds today's claude array, in its order, with the runtime's own command and permission mode", () => {
    const cc = runtime({ runtimes: { "claude-code": { kind: "claude-code", command: "/opt/claude", permissionMode: "acceptEdits" } } });
    expect(cc.launchArgs(full)).toEqual([
      "/opt/claude", "--name", full.name, "--model", "opus", "--effort", "high", "--permission-mode", "acceptEdits",
      "--plugin-dir", "/opt/klyro/plugin", "--settings", "/s/settings.json", "--append-system-prompt", "-- the owner's additions",
    ]);
    expect(runtime().launchArgs(bare)).toEqual(["claude", "--name", bare.name, "--settings", "/s/m.json"]);
    expect(cc.launchOptions()).toEqual({ permissionMode: "acceptEdits" });
    expect(runtime().launchOptions()).toEqual({ permissionMode: null });
  });

  const optional = ["model", "effort", "pluginDir", "appendSystemPrompt"] as const;
  const inputs: LaunchInput[] = [full, bare, ...optional.map((key) => ({ ...full, [key]: null })), ...optional.map((key) => ({ ...bare, [key]: full[key] }))];
  it.each([null, "plan"])("reads back every input it builds, with permission mode %s", (permissionMode) => {
    const cc = runtime({ sessions: { permissionMode } });
    for (const input of inputs) {
      expect(cc.parseLaunchArgs(cc.launchArgs(input)), JSON.stringify(input)).toEqual({ ...input, program: "claude", options: { permissionMode } });
    }
  });

  const base = () => runtime({ sessions: { permissionMode: "acceptEdits" } }).launchArgs(full);
  const refused: Array<[string, () => string[]]> = [
    ["an extra flag", () => [...base(), "--dangerously-skip-permissions", "true"]],
    ["a lone extra flag", () => [...base(), "--dangerously-skip-permissions"]],
    ["two flags out of order", () => ["claude", "--model", "opus", "--name", full.name, ...base().slice(5)]],
    ["a flag given twice", () => { const argv = base(); argv.splice(5, 0, "--model", "opus"); return argv; }],
    ["a value that starts with -", () => base().map((arg, i, all) => (all[i - 1] === "--model" ? "-x" : arg))],
    ["no --name", () => base().filter((_, i, all) => all[i] !== "--name" && all[i - 1] !== "--name")],
    ["a missing value", () => base().slice(0, -1)],
    ["no program", () => []],
  ];
  it.each(refused)("refuses %s", (_name, argv) => {
    expect(runtime().parseLaunchArgs(argv())).toBeUndefined();
  });

  it("keeps --append-system-prompt's value even when it starts with -", () => {
    expect(runtime().parseLaunchArgs(base())?.appendSystemPrompt).toBe("-- the owner's additions");
  });
});

describe("claude-code promptArgs and resumeArgs", () => {
  it("ends the options before the prompt, so a prompt that starts with - stays a prompt", () => {
    expect(runtime().promptArgs("--help me")).toEqual(["--", "--help me"]);
  });

  it("appends --resume and the conversation id, and nothing else", () => {
    const argv = runtime().launchArgs(full);
    expect(runtime().resumeArgs?.(argv, "1111")).toEqual([...argv, "--resume", "1111"]);
  });
});

describe("claude-code ask", () => {
  const ask = async (model: string | null) => {
    const seen: Array<{ program: string; args: readonly string[]; options: RunOptions | undefined }> = [];
    const result = await runtime({ sessions: { claude: "/opt/claude" } }).ask(
      async (program, args, options) => {
        seen.push({ program, args, options });
        return { code: 0, stdout: "PICK: a\n", stderr: "" };
      },
      { prompt: "-pick one", model, env: { PATH: "/bin" }, timeoutMs: 1234 },
    );
    return { result, seen };
  };

  it("runs the command with no tools and no session, then --model only when set, then -- and the prompt", async () => {
    const flags = ["-p", "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"];
    const withModel = await ask("sonnet");
    expect(withModel.result).toEqual({ ok: true, reply: "PICK: a\n" });
    expect(withModel.seen).toEqual([{ program: "/opt/claude", args: [...flags, "--model", "sonnet", "--", "-pick one"], options: { timeoutMs: 1234, env: { PATH: "/bin" }, input: "" } }]);
    const without = await ask(null);
    expect(without.seen[0]?.args).toEqual([...flags, "--", "-pick one"]);
  });

  it("fails with the command, the exit code and stderr's last line, cut to 500 characters, and no env value", async () => {
    const cc = runtime();
    const failed = await cc.ask(async () => ({ code: 2, stdout: "", stderr: `first\n${"x".repeat(600)}\n` }), { prompt: "p", model: null, env: { TOKEN: "secret" }, timeoutMs: 1 });
    expect(failed).toEqual({ ok: false, error: `claude exited 2: ${"x".repeat(600)}`.slice(0, 500) });
    expect(JSON.stringify(failed)).not.toContain("secret");
  });
});

describe("INHERITED_ENV_PREFIXES", () => {
  it("is Claude Code's prefix, over every runtime kind", () => {
    expect(INHERITED_ENV_PREFIXES).toEqual(["CLAUDE"]);
  });
});
