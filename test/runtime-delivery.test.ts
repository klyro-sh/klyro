import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { runGuardHook } from "../src/plugin/guard-hook.js";
import { pluginDir, sessionStartContext } from "../src/plugin/hooks.js";
import { agentOverrides, readAgents, RoleError, rolesView, shippedPrompt } from "../src/roles.js";
import { CLAUDE_CODE_DELIVERY, rolePluginRoot } from "../src/runtimes/claude-code/plugin.js";
import { CLAUDE_CODE_CONTEXT_LIMIT } from "../src/runtimes/claude-code/rules.js";
import { hookAdapter } from "../src/runtimes/hook-adapters.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { RUNTIME_KINDS } from "../src/runtimes/types.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { MINIMAL_ENTRIES } from "./runtime-names.js";

/**
 * Delivery of the role's rules, skill, additions and helper agents as a
 * runtime operation (klyro-sh/klyro#261): Claude Code's plugin build behind
 * `AgentRuntime.delivery`, the shared rules with Claude Code's appendix, and
 * the start-context hook that stays off the config.
 */

const ROOT = join(import.meta.dirname, "..");
const PLUGIN = pluginDir();
const FIXTURE = join(import.meta.dirname, "fixtures", "role-plugin-261");

async function listFiles(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full, base)));
    else out.push(relative(base, full));
  }
  return out.sort();
}

describe("Claude Code's delivery", () => {
  it("builds the same copy as buildRolePlugin did before the move", async () => {
    const root = await tempDir();
    const configDir = join(root, "config");
    await mkdir(join(configDir, "prompts"), { recursive: true });
    await writeFile(join(configDir, "prompts", "klyro-fixture-helper.md"), "Check twice.\n");
    const config = parseConfig({ sessions: { agents: { "klyro-fixture-helper": "sonnet" } } });
    const agents = await readAgents(FIXTURE);
    const overrides = await agentOverrides(config, configDir, agents);
    const stateDir = join(root, "state");
    const input = { pluginDir: FIXTURE, stateDir, bin: "/opt/klyro/dist/bin.js", agents, overrides, leaveOut: [] };
    const { pluginDir: dir } = await CLAUDE_CODE_DELIVERY.prepare(async () => input, { inUse: [], now: 0 });
    if (dir === null) throw new Error("no plugin folder");
    expect(await CLAUDE_CODE_DELIVERY.plan(async () => input)).toEqual({ pluginDir: dir, generated: true });
    // Recorded by running buildRolePlugin from src/roles.ts at cabb05a (main before this change) on the same fixture, bin, config and additions.
    expect(dir).toBe(join(rolePluginRoot(stateDir), "f1037bf74646f2155261"));
    const sums: Record<string, string> = {};
    for (const file of await listFiles(dir)) sums[file] = createHash("sha256").update(await readFile(join(dir, file))).digest("hex");
    expect(sums).toEqual({
      ".klyro-generated": "8c2dc963b5d316d044a08d642996b31291330dc0a42997a2bc442a4cac3b2ac2",
      "agents/klyro-fixture-helper.md": "e1a4d82bd727084d79a12c1033c25927964c0f080c7c57d74086c06434b0eeba",
      "agents/klyro-fixture-other.md": "b99534d9b2bf082e086ee72aa51b2d40a45377f89c33b3e23d4ec5ed931a2a37",
      "bin/klyro": "2ce6f91028b9b05f1bb3249ada4ed3bebcd7989c3071e82156100cd719122b72",
      "hooks/hooks.json": "0e0a67c6fad14dd9613c76743fe3c6b73d0896f87c8ad490ae9afb863558552c",
      "rules/KLYRO-RULES.md": "60dec1276d3e2f2ac4414192c0313a9d56737f60e1fc1de07a5d8098d96384a3",
    });
  });

  it("leaves an agent's file out of a copy of its own, and keeps every other file and guard hook", async () => {
    const stateDir = await tempDir();
    const agents = await readAgents(PLUGIN);
    const input = { pluginDir: PLUGIN, stateDir, bin: "/opt/klyro/dist/bin.js", agents, overrides: new Map([["klyro-code-reviewer", { model: "sonnet" }]]), leaveOut: [] as string[] };
    const build = async (leaveOut: string[], overrides: typeof input.overrides = input.overrides) => {
      const { pluginDir: dir } = await CLAUDE_CODE_DELIVERY.prepare(async () => ({ ...input, overrides, leaveOut }), { inUse: [], now: 0 });
      if (dir === null) throw new Error("no plugin folder");
      return { dir, files: await listFiles(dir), hooks: await readFile(join(dir, "hooks", "hooks.json"), "utf8") };
    };
    const whole = await build([]);
    const without = await build(["klyro-code-reviewer"]);
    expect(without.dir).not.toBe(whole.dir);
    expect(without.files).toEqual(whole.files.filter((file) => file !== join("agents", "klyro-code-reviewer.md")));
    expect(without.hooks).toBe(whole.hooks);
    // Leaving an agent out needs a copy also when nothing else is changed.
    const alone = await build(["klyro-code-reviewer"], new Map());
    expect(alone.dir.startsWith(rolePluginRoot(stateDir))).toBe(true);
    expect(alone.hooks).toBe(whole.hooks);
  });

  it("is the claude-code runtime's delivery, with its appendix; with plugin off it loads none", async () => {
    const runtime = resolveRuntime(parseConfig({}), "claude-code");
    expect(runtime.delivery).toBe(CLAUDE_CODE_DELIVERY);
    expect(runtime.delivery.rulesAppendix).toBe("claude-code.md");
    const off = resolveRuntime(parseConfig({ runtimes: { "claude-code": { kind: "claude-code", plugin: false } } }), "claude-code");
    const input = { pluginDir: PLUGIN, stateDir: await tempDir(), bin: "/b", agents: [], overrides: new Map(), leaveOut: [] };
    // A plugin-off delivery never asks for its input, so no helper agent or additions file is read.
    const never = async (): Promise<typeof input> => {
      throw new Error("a plugin-off delivery read its input");
    };
    expect(await off.delivery.plan(never)).toEqual({ pluginDir: null, generated: false });
    expect(await off.delivery.prepare(never, { inUse: [], now: 0 })).toEqual({ pluginDir: null });
    // Its sessions load no plugin, so no SessionStart hook adds the rules or an appendix.
    expect(off.delivery.rulesAppendix).toBeNull();
    // The shipped plugin, unchanged, when no helper agent has an override.
    expect(await runtime.delivery.plan(async () => input)).toEqual({ pluginDir: PLUGIN, generated: false });
  });

  it("refuses an agent's invalid additions with today's RoleError text", async () => {
    const configDir = await tempDir();
    await mkdir(join(configDir, "prompts"), { recursive: true });
    await writeFile(join(configDir, "prompts", "klyro-lookup.md"), "bad\u0007bell");
    const agents = await readAgents(PLUGIN);
    const error = await agentOverrides(parseConfig({}), configDir, agents).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RoleError);
    expect((error as Error).message).toBe("the owner's additions for klyro-lookup are not valid (additions may not hold control or hidden characters (U+0007)); fix them with `klyro role prompt klyro-lookup`");
  });
});

describe("the rules a session role sees", () => {
  it("puts Claude Code's appendix after the shared rules and before the worker skill", async () => {
    const rules = (await readFile(join(PLUGIN, "rules", "KLYRO-RULES.md"), "utf8")).trim();
    const text = await shippedPrompt(PLUGIN, "worker", "claude-code.md");
    expect(text.startsWith(`${rules}\n\n## Claude Code\n`)).toBe(true);
    expect(text.indexOf("## Claude Code")).toBeLessThan(text.indexOf("# Klyro worker"));
    const view = await rolesView({ pluginDir: PLUGIN, configDir: await tempDir(), config: parseConfig({}), passkey: false });
    expect(view.roles.find((r) => r.name === "worker")?.shipped).toBe(text);
    // A helper agent's prompt is its own file, with no appendix.
    expect(view.roles.find((r) => r.name === "klyro-lookup")?.shipped).not.toContain("## Claude Code");
  });

  it("holds the playbook on exactly the kinds whose delivery says so, and each kind's own appendix", async () => {
    const playbook = "\n# Klyro worker\n";
    const inText: string[] = [];
    for (const kind of RUNTIME_KINDS) {
      const { delivery } = resolveRuntime(parseConfig({ runtimes: { [kind]: MINIMAL_ENTRIES[kind] } }), kind);
      if (delivery.playbookInText === true) inText.push(kind);
      if (hookAdapter(kind) === undefined) {
        // Nothing prints a start context there, so its first prompt may not point to one.
        expect(delivery.playbookInText, kind).toBeUndefined();
        continue;
      }
      const text = await sessionStartContext({ KLYRO_ROLE: "worker" }, { source: "startup" }, undefined, { kind: kind as "claude-code" | "codex" });
      expect(text.includes(playbook), kind).toBe(delivery.playbookInText === true);
      expect(text, kind).toContain((await readFile(join(PLUGIN, "rules", delivery.rulesAppendix ?? expect.fail(kind)), "utf8")).trim());
    }
    expect(inText).toEqual(["codex"]);
  });

  it("gives a worker the shared rules, then the appendix, then this session's lines", async () => {
    const text = await sessionStartContext({ KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2", KLYRO_SESSION: "s" }, { source: "startup" });
    const rules = text.indexOf("# Klyro rules");
    const appendix = text.indexOf("\n## Claude Code\n");
    const session = text.indexOf("\n## This session\n");
    expect(rules).toBe(0);
    expect(appendix).toBeGreaterThan(rules);
    expect(session).toBeGreaterThan(appendix);
    expect(text.length).toBeLessThanOrEqual(CLAUDE_CODE_CONTEXT_LIMIT);
  });

  it("never cuts the longest start context, a compacted manager while the owner is away, with the shipped rules", async () => {
    const env = { KLYRO_ROLE: "manager", KLYRO_REF: "klyro-sh/klyro#272", KLYRO_SESSION: "klyro-manager-klyro-sh-klyro-272-a1b2c3" };
    const text = await sessionStartContext(env, { source: "compact" }, undefined, { away: true });
    expect(text.length).toBeLessThan(10_000);
    expect(text).not.toContain("cut short");
    expect(text).toContain("The owner is away now");
    expect(text.trimEnd().endsWith("watcher is running.")).toBe(true);
  });

  it("cuts rules over the limit as before, ending with the cut-short line", async () => {
    const dir = await tempDir();
    const rules = join(dir, "KLYRO-RULES.md");
    await writeFile(rules, `# rules\n\n${"x".repeat(12_000)}\n`);
    const text = await sessionStartContext({ KLYRO_ROLE: "worker" }, { source: "startup" }, rules);
    expect(text.length).toBeLessThanOrEqual(10_000);
    expect(text.endsWith("(rules cut short at the size limit)")).toBe(true);
  });
});

describe("the start-context and guard hooks", () => {
  /** The relative static imports of a source file, `import type` included (a type-only edge still ties the modules together), as absolute .ts paths. */
  async function importsOf(file: string): Promise<string[]> {
    const text = await readFile(file, "utf8");
    const specs = [...text.matchAll(/^(?:import|export)\s+(?:[^"';]*?\sfrom\s+)?["'](\.{1,2}\/[^"']+)["']/gm)].map((m) => m[1] ?? "");
    return specs.map((spec) => resolve(dirname(file), spec.replace(/\.js$/, ".ts")));
  }

  it("load none of the config, the roles service, the runtime registry or the plugin builder", async () => {
    const seen = new Set<string>();
    const queue = [join(ROOT, "src", "plugin", "hooks.ts")];
    while (queue.length > 0) {
      const file = queue.pop() ?? "";
      if (seen.has(file)) continue;
      seen.add(file);
      queue.push(...(await importsOf(file)));
    }
    const loaded = [...seen].map((f) => relative(ROOT, f).split("\\").join("/"));
    expect(loaded).toContain("src/runtimes/claude-code/rules.ts");
    expect(loaded).toContain("src/runtimes/codex/rules.ts");
    for (const banned of ["src/config.ts", "src/roles.ts", "src/runtimes/index.ts", "src/runtimes/claude-code/plugin.ts"]) expect(loaded, banned).not.toContain(banned);
  });

  it("finds an import through the walk, so the check above can fail", async () => {
    const file = join(await tempDir(), "a.ts");
    await writeFile(file, 'import { x } from "./config.js";\nimport type { Y } from "./roles.js";\nexport { z } from "./runtimes/index.js";\n');
    expect((await importsOf(file)).map((f) => f.split("/").at(-1))).toEqual(["config.ts", "roles.ts", "index.ts"]);
  });

  it("still answer with a config file that does not parse", async () => {
    const paths = await tempPaths();
    await mkdir(dirname(paths.configFile), { recursive: true });
    await writeFile(paths.configFile, "{ this is not json");
    const env = { KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2", KLYRO_SESSION: "s" };
    let input = "";
    let output = "";
    const program = buildProgram({
      env,
      paths,
      run: fakeRunner(() => undefined).run,
      out: (text) => {
        output += text;
      },
      fail: () => {},
      interactive: async () => 0,
      clock: new FakeClock(),
      stdin: async () => input,
    });
    program.exitOverride();
    input = JSON.stringify({ hook_event_name: "SessionStart", source: "startup" });
    await program.parseAsync(["node", "klyro", "hook", "session-start"]);
    const context = JSON.parse(output).hookSpecificOutput.additionalContext as string;
    expect(context).toContain("# Klyro rules");
    expect(context).toContain("## Claude Code");
    expect(context).toContain("load the `klyro:worker` skill");

    const deny = JSON.parse(await runGuardHook("guard-bash", env, JSON.stringify({ tool_name: "Bash", tool_input: { command: "gh pr merge 1" } }), paths.stateDir, paths.configDir));
    expect(deny.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    output = "";
    input = JSON.stringify({ tool_name: "Bash", tool_input: { command: "gh pr merge 1" } });
    await buildProgram({ env, paths, run: fakeRunner(() => undefined).run, out: (text) => { output += text; }, fail: () => {}, interactive: async () => 0, clock: new FakeClock(), stdin: async () => input }).exitOverride().parseAsync(["node", "klyro", "hook", "guard-bash"]);
    expect(JSON.parse(output).hookSpecificOutput).toMatchObject({ permissionDecision: "deny" });
  });
});
