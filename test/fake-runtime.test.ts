import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { type LaunchInput, RUNTIME_CAPABILITIES, type SecurityPolicy } from "../src/runtimes/types.js";
import { fakeHookInput, fakeRuntime, fakeWorld, readFakeSettings } from "./fake-runtime.js";
import { isolateEach, RUNTIME_CASES, runtimeContract } from "./runtime-contract.js";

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

const BARE = RUNTIME_CAPABILITIES.filter((capability) => capability !== "pre-tool-hook" && capability !== "file-deny-rules");

runtimeContract("the fake runtime", () => ({ ...fakeWorld(fakeRuntime()), id: "fake" }));
runtimeContract("a fake runtime with only its guard and deny rules", () => ({ ...fakeWorld(fakeRuntime({ id: "bare", lacks: BARE })), id: "bare" }));

runtimeContract(
  "a fake runtime with variables of its own",
  () => fakeWorld({ ...fakeRuntime(), sessionEnv: (stateDir) => ({ FAKE_AGENT_HOME: `${stateDir}/fake-agent` }) }),
  RUNTIME_CASES.filter(({ name }) => name === "session environment"),
);

// The fake carries Claude Code's kind (see fakeRuntime), so a case that chose by kind would treat it as Claude Code.
describe("no case but identity reads the runtime's kind", () => {
  isolateEach();
  for (const c of RUNTIME_CASES.filter(({ name }) => name !== "identity")) {
    it(c.name, async () => {
      const kind = vi.fn(() => "claude-code" as const);
      await c.run(fakeWorld(Object.defineProperty(fakeRuntime(), "kind", { get: kind })));
      expect(kind).not.toHaveBeenCalled();
    });
  }
});

const claude = resolveRuntime(parseConfig({}), "claude-code");
const fake = fakeRuntime();

const LAUNCH: LaunchInput = { name: "klyro-worker", model: "small", effort: null, settingsFile: "/s/settings.json", pluginDir: null, appendSystemPrompt: "a=b\nc", confined: false };
const POLICY: SecurityPolicy = {
  role: "worker",
  autoCompactPercent: null,
  remoteControl: "owner",
  ownMcpAddresses: [
    { kind: "localhost", port: 7171 },
    { kind: "domain", domain: "ts.net", path: "/mcp" },
  ],
  rules: [
    { kind: "read", path: "~/.ssh/**" },
    { kind: "command", pattern: "gh auth *" },
  ],
  sandbox: { writable: ["/cache"], allowedHosts: ["a.example"], outsideCommands: ["gh pr view *"], failIfUnavailable: true },
};

describe("the fake and Claude Code do not read each other's formats", () => {
  // Each argv starts with the reader's own command, so only the format can make it refuse.
  it("the claude-code runtime refuses the fake's argv", () => {
    const [, ...args] = fake.launchArgs(LAUNCH);
    expect(claude.parseLaunchArgs([fake.command, ...args])).toBeUndefined();
    expect(claude.parseLaunchArgs([claude.command, ...args])).toBeUndefined();
  });

  it("the fake refuses Claude Code's argv", () => {
    const [, ...args] = claude.launchArgs(LAUNCH);
    expect(fake.parseLaunchArgs([claude.command, ...args])).toBeUndefined();
    expect(fake.parseLaunchArgs([fake.command, ...args])).toBeUndefined();
  });

  it("the claude-code runtime finds no command in the fake's hook input", () => {
    const stdin = fakeHookInput("guard-bash", { line: "ls", at: "/w" });
    expect(claude.hooks.event("guard-bash", stdin)).toMatchObject({ kind: "tool-call", tool: "shell", command: "" });
    expect(fake.hooks.event("guard-bash", stdin)).toMatchObject({ command: "ls" });
  });

  it("the fake finds no command in Claude Code's hook input", () => {
    const stdin = JSON.stringify({ cwd: "/w", tool_name: "Bash", tool_input: { command: "ls" } });
    expect(fake.hooks.event("guard-bash", stdin)).toMatchObject({ kind: "tool-call", tool: "shell", command: "" });
    expect(claude.hooks.event("guard-bash", stdin)).toMatchObject({ command: "ls" });
  });
});

describe("the fake's own formats", () => {
  it("has no member of a capability it lacks", () => {
    const without = fakeRuntime({ lacks: ["resume", "transcripts-with-usage"] });
    expect(without).not.toHaveProperty("resumeArgs");
    expect(without).not.toHaveProperty("transcripts");
    expect(fakeWorld(without)).not.toHaveProperty("transcripts");
    expect(fake).toHaveProperty("resumeArgs");
    expect(fake).toHaveProperty("transcripts");
  });

  it("refuses an argv with an unknown or repeated key, a prompt or a conversation", () => {
    const argv = fake.launchArgs(LAUNCH);
    expect(fake.parseLaunchArgs(argv)).toMatchObject(LAUNCH);
    for (const extra of [["color=red"], ["model=large"], ["say=hello"], ["continue", "id-1"], ["--help"]]) {
      expect(fake.parseLaunchArgs([...argv, ...extra]), extra.join(" ")).toBeUndefined();
    }
    expect(fake.parseLaunchArgs([...argv.slice(0, 2), "model=small", "name=klyro-worker"]), "settings out of order").toBeUndefined();
    const confined = fake.launchArgs({ ...LAUNCH, confined: true });
    expect(fake.parseLaunchArgs(confined)).toMatchObject({ ...LAUNCH, confined: true });
    expect(fake.parseLaunchArgs(confined.map((arg) => (arg === "confined=yes" ? "confined=no" : arg)))).toBeUndefined();
  });

  it("reads the prompt after a resumed argv", () => {
    const resumed = fake.resumeArgs?.(fake.launchArgs(LAUNCH), "id-1") ?? [];
    expect(resumed.slice(-2)).toEqual(["continue", "id-1"]);
    expect(fakeWorld(fake).promptOf([...resumed, ...fake.promptArgs("a=b\nc")])).toBe("a=b\nc");
  });

  it("holds back typing on a screen it does not know", () => {
    expect(fake.screen.typedText("$ ")).toBeTruthy();
    expect(fake.screen.typedText("fake… working")).toBeUndefined();
    expect(fake.screen.typedText("fake> ?")).toBe("?");
    expect(["$ ", "fake… working", "fake>", "fake> ?"].map((s) => fake.screen.boxFound(s))).toEqual([false, false, true, true]);
  });

  it("reads its settings back and throws on any other text", () => {
    expect(readFakeSettings(JSON.stringify(fake.security.render(POLICY)))).toEqual({
      forbid: POLICY.rules,
      cage: { hosts: ["a.example"], write: ["/cache"], outside: ["gh pr view *"], must: true },
      shun: ["here:7171", "under ts.net /mcp"],
    });
    expect(fakeWorld(fake).security.ownMcpAddresses?.(fake.security.render(POLICY))).toEqual(POLICY.ownMcpAddresses);
    for (const text of ["not json", "{}", JSON.stringify(claude.security.render(POLICY))]) {
      expect(() => readFakeSettings(text), text).toThrow("not fake-agent settings");
    }
  });
});

it("a config cannot name the fake as a runtime kind", () => {
  expect(() => parseConfig({ runtimes: { x: { kind: "claude-code" } } })).not.toThrow();
  expect(() => parseConfig({ runtimes: { x: { kind: "fake" } } })).toThrow(/must be a runtime kind Klyro has/);
});
