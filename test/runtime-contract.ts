/**
 * The runtime contract: what every `AgentRuntime` (src/runtimes/types.ts)
 * owes the pipeline, written only against that interface. A new runtime
 * passes `runtimeContract`, run from its own test file with a world that
 * knows its formats: how to read its argv, settings and refusals back, and
 * what its screens, hook calls and transcripts look like.
 * test/runtime-contract.test.ts runs it, and shows that a broken runtime
 * fails.
 *
 * Every case runs on a fresh world. Where the interface lets a runtime say
 * null, "cannot say" or leave a member out, so does the case.
 *
 * `runtimeContract` runs each case isolated (`isolate`): a case that starts a
 * process, uses the network or leaves a file in the home or temporary folder
 * fails, also when the runtime swallowed the error. Only a test file can mock
 * a module, so each one mocks `node:child_process` with functions that throw,
 * as test/runtime-contract.test.ts does; without that mock every case fails.
 */
import * as childProcess from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runner } from "../src/exec.js";
import { type Env, resolvePaths } from "../src/paths.js";
import { readAgents } from "../src/roles.js";
import {
  type AgentRuntime,
  type DeliveryInput,
  type DeliveryOverride,
  type DenyRule,
  type HookEvent,
  type LaunchInput,
  type McpAddress,
  NAMED_KEYS,
  type ProbeRun,
  RUNTIME_CAPABILITIES,
  RUNTIME_KINDS,
  type RuntimeCapability,
  type RuntimeProbe,
  type SecurityPolicy,
} from "../src/runtimes/types.js";
import { CREDENTIAL_PATHS } from "../src/sessions/protected-paths.js";
import { buildSecurityPolicy, ownMcpAddresses } from "../src/sessions/sandbox.js";
import { expectOnlyEmptyRun } from "./helpers.js";

/** What a program run gives back. */
export interface CliOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** A rendered sandbox, read back from the settings. */
export interface SandboxReadBack {
  readonly hosts: readonly string[];
  readonly writable: readonly string[];
  readonly outside: readonly string[];
  readonly failIfUnavailable: boolean;
}

/**
 * A runtime and what only its own test file knows: its formats. `promptOf`,
 * `hooks.denied` and the readers in `security` never throw, whatever a broken
 * runtime hands them, so it fails with an AssertionError.
 */
export interface RuntimeWorld {
  readonly runtime: AgentRuntime;
  /** The id the runtime was made under. */
  readonly id: string;
  /** The prompt the CLI would take from a whole argv, a session's or a one-shot ask's; undefined when it would read the prompt as an option or find none. */
  promptOf(argv: readonly string[]): string | undefined;
  readonly hooks: {
    readonly samples: readonly { readonly hook: string; readonly stdin: string; readonly event: HookEvent }[];
    /** The hooks whose reply can refuse a tool call. */
    readonly guardHooks: readonly string[];
    /** The reason Klyro gave for a refusal, without a prefix the adapter adds; undefined for output that refuses nothing, "" included. */
    denied(output: string): string | undefined;
  };
  readonly screens: {
    /** Text typed in the input box and not sent. */
    readonly typed: string;
    /** An input box with nothing typed. */
    readonly empty: string;
    /** A menu in plain text, for `state` and `menuOptions`. */
    readonly menu: { readonly screen: string; readonly options: readonly number[] };
    /** A styled screen whose input box shows a menu. */
    readonly boxMenu: string;
    readonly running: string;
    /** Input-box text the CLI only suggests; null for a CLI that suggests none. */
    readonly hidden: { readonly screen: string; readonly text: string } | null;
    /** The folder-trust prompt as it first shows, and the clone it names, if it names one; null for a CLI without one. */
    readonly trust: { readonly screen: string; readonly folder: string; readonly home: string; readonly clone?: string } | null;
  };
  /** What the CLI returns for a one-shot ask with this reply. */
  answer(reply: string): CliOutput;
  /** What the CLI returns for each call of a helper run with this reply, its isolation check included; only for a runtime with `helper-confinement`. */
  helperAnswer?(args: readonly string[], reply: string): CliOutput;
  /** Only for a runtime whose helper runs in Klyro's own sandbox, which no `Runner` call shows. */
  readonly sandboxedHelper?: {
    /** What the run answers from now on, and whether the sandbox holds and an `rg` is found. */
    set(scene: { readonly reply: string; readonly holds: boolean; readonly ripgrep: boolean }): void;
    /** What each run got, in order. */
    readonly runs: readonly { readonly command: string; readonly folder: string | undefined; readonly prompt: string; readonly signal: AbortSignal | undefined; readonly timeoutMs: number }[];
  };
  readonly probe: {
    /** Installed, new enough and signed in. */
    readonly ready: ProbeRun;
    /** Null for a CLI with no sign-in. */
    readonly signedOut: ProbeRun | null;
    /** Exits 0 with text the CLI does not print: `marker`, a unique word, on stdout and stderr, and no `x.y.z`. */
    readonly garbage: { readonly run: ProbeRun; readonly marker: string };
  };
  readonly security: {
    denies(settings: Record<string, unknown>, rule: DenyRule): boolean;
    /** Null when the settings hold no sandbox, or one that a command may leave or that allows other hosts. */
    sandbox(settings: Record<string, unknown>): SandboxReadBack | null;
    /**
     * The addresses whose MCP servers the settings keep a session from
     * loading; empty when they name none. A runtime that renders session
     * settings needs it: "security policy" fails without it.
     */
    ownMcpAddresses?(settings: Record<string, unknown>): readonly McpAddress[];
  };
  readonly transcripts?: {
    /** Writes one session transcript with one model reply under `home`. The case makes and removes `home`. */
    write(home: string, cwd: string, usage: { readonly input: number; readonly output: number }): Promise<{ env: Env; path: string; id: string }>;
  };
}

export interface RuntimeCase {
  readonly name: string;
  run(world: RuntimeWorld): Promise<void>;
}

const REPO = join(import.meta.dirname, "..");
/** The shipped plugin. */
const PLUGIN = join(REPO, "plugin");

const has = (runtime: AgentRuntime, capability: RuntimeCapability) => runtime.capabilities.has(capability);

/** Runs `use` in a fresh temporary folder and removes it. */
async function inTempDir(use: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "klyro-runtime-contract-"));
  try {
    await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Runs `use` with a state folder that the runtime takes as its own, outside
 * the home `isolate` watches. Afterwards it may hold an empty `run` and
 * nothing else.
 */
async function inOwnStateDir(use: (stateDir: string) => Promise<void>): Promise<void> {
  await inTempDir(async (stateDir) => {
    vi.stubEnv("KLYRO_STATE_DIR", stateDir);
    await use(stateDir);
    await expectOnlyEmptyRun(stateDir);
  });
}

/** What `run` resolves with; a rejection fails the case. */
async function resolved<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    return expect.fail(`${what} rejected: ${String(error)}`);
  }
}

/** Every file under `dir`, by relative path, with its text. */
async function filesUnder(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    files.set(relative(dir, path), entry.isFile() ? await readFile(path, "utf8") : "(not a file)");
  }
  return files;
}

/** The delivery input over the shipped plugin and its agents. */
async function deliveryInput(stateDir: string, overrides: ReadonlyMap<string, DeliveryOverride> = new Map()): Promise<DeliveryInput> {
  return { pluginDir: PLUGIN, stateDir, bin: join(REPO, "dist", "bin.js"), agents: await readAgents(PLUGIN), overrides, leaveOut: [] };
}

/** Every launch input the runtime can be given; the last one has every field it takes. */
async function launchInputs({ runtime }: RuntimeWorld): Promise<LaunchInput[]> {
  const { catalog } = runtime;
  const madeUp = catalog.models.length === 0 && catalog.acceptsOtherModels ? ["klyro-made-up-model"] : [];
  let takesPlugin = false;
  await inTempDir(async (stateDir) => {
    const input = () => deliveryInput(stateDir);
    takesPlugin = (await runtime.delivery.prepare(input, { inUse: [], now: 0 })).pluginDir !== null;
  });
  const inputs: LaunchInput[] = [];
  for (const model of [null, ...catalog.models, ...madeUp]) {
    for (const effort of [null, ...catalog.effortLevels]) {
      for (const pluginDir of [null, ...(takesPlugin ? [`/klyro contract/the "plugin" it's in`] : [])]) {
        for (const appendSystemPrompt of [null, "-starts with a dash", "--", "one line\nand another", `Say "hi" and don't stop`]) {
          inputs.push({ name: `klyro "worker" it's 1`, model, effort, settingsFile: `/klyro contract/it's "here"/settings.json`, pluginDir, appendSystemPrompt, confined: false });
        }
      }
    }
  }
  return inputs;
}

/** A launch with every field the runtime takes. */
async function fullLaunch(world: RuntimeWorld): Promise<LaunchInput> {
  return (await launchInputs(world)).at(-1) ?? expect.fail("no launch input");
}

/** Whether `argv` holds every element of `part`, in its order. */
function holdsInOrder(argv: readonly string[], part: readonly string[]): boolean {
  let next = 0;
  for (const arg of argv) if (next < part.length && arg === part[next]) next += 1;
  return next === part.length;
}

/** Only a track author's policy has these, which a runtime need not run: it renders each, or refuses the policy with the rule's kind named. */
const REACH: readonly DenyRule[] = [
  { kind: "reach", what: "web" },
  { kind: "reach", what: "connectors" },
];

const NOT_DENIED: DenyRule = { kind: "read", path: "/klyro-not-denied" };

function policyFor(role: SecurityPolicy["role"], sandbox: boolean, failIfUnavailable: boolean): SecurityPolicy {
  return buildSecurityPolicy({
    role,
    stateDir: "/klyro-contract/state",
    configDir: "/klyro-contract/config",
    sandbox,
    failIfUnavailable,
    allowDomains: ["klyro-contract.example"],
    writable: ["/klyro-contract/writable"],
    autoCompactPercent: null,
    remoteControl: "owner",
    ownMcpAddresses: ownMcpAddresses(7171),
    stateEntries: [],
  });
}

const sorted = (items: readonly string[]) => [...items].sort();

export const RUNTIME_CASES: readonly RuntimeCase[] = [
  {
    name: "identity",
    async run({ runtime, id }) {
      expect(runtime.id).toBe(id);
      expect(RUNTIME_KINDS).toContain(runtime.kind);
      for (const field of ["displayName", "command", "installHint"] as const) expect(runtime[field].trim(), field).not.toBe("");
      for (const capability of runtime.capabilities) expect(RUNTIME_CAPABILITIES).toContain(capability);
      for (const list of ["models", "effortLevels"] as const) {
        const names = runtime.catalog[list];
        for (const name of names) expect(name.trim(), `a name in ${list}`).not.toBe("");
        expect(new Set(names).size, `distinct names in ${list}`).toBe(names.length);
      }
    },
  },
  {
    name: "capabilities match members",
    async run({ runtime, hooks, transcripts }) {
      expect(typeof runtime.resumeArgs, "resumeArgs").toBe(has(runtime, "resume") ? "function" : "undefined");
      if (has(runtime, "helper-confinement")) {
        for (const member of ["runHelper", "helperIsolation"] as const) expect(typeof runtime[member], member).toBe("function");
      }
      if (has(runtime, "transcripts-with-usage")) {
        expect(typeof runtime.transcripts, "transcripts").toBe("function");
        expect(transcripts, "the world's transcripts").toBeDefined();
      }
      if (has(runtime, "pre-tool-hook")) {
        expect(hooks.guardHooks.length, "guard hooks").toBeGreaterThan(0);
        for (const hook of hooks.guardHooks) {
          expect(hooks.samples.some((s) => s.hook === hook && s.event.kind === "tool-call"), `a tool-call sample for ${hook}`).toBe(true);
        }
      } else {
        expect(hooks.guardHooks).toEqual([]);
      }
    },
  },
  {
    name: "launch argv round trip",
    async run(world) {
      const { runtime } = world;
      for (const input of await launchInputs(world)) {
        const argv = runtime.launchArgs(input);
        expect(argv[0]).toBe(runtime.command);
        expect(runtime.parseLaunchArgs(argv)).toEqual({ program: runtime.command, ...input, options: runtime.launchOptions() });
      }
    },
  },
  {
    name: "confined launch",
    async run(world) {
      const { runtime } = world;
      const open = await fullLaunch(world);
      const input = { ...open, confined: true };
      let argv: string[];
      try {
        argv = runtime.launchArgs(input);
      } catch (error) {
        // A runtime that cannot hold a track author says so, rather than start one with more.
        expect(String(error)).toContain("track-author");
        return;
      }
      expect(argv, "a confined command line and an open one").not.toEqual(runtime.launchArgs(open));
      expect(runtime.parseLaunchArgs(argv)).toEqual({ program: runtime.command, ...input, options: runtime.launchOptions() });
    },
  },
  {
    name: "foreign argv",
    async run(world) {
      const { runtime } = world;
      const built = runtime.launchArgs(await fullLaunch(world));
      for (const argv of [[], [runtime.command], [...built, "--klyro-unknown", "x"]]) {
        expect(runtime.parseLaunchArgs(argv), JSON.stringify(argv)).toBeUndefined();
      }
    },
  },
  {
    name: "prompt stays a prompt",
    async run(world) {
      const { runtime } = world;
      const argv = runtime.launchArgs(await fullLaunch(world));
      for (const prompt of ["hello", "-rf /", "--help", "one line\nand another"]) {
        expect(world.promptOf([...argv, ...runtime.promptArgs(prompt)])).toBe(prompt);
      }
    },
  },
  {
    name: "resume argv",
    async run(world) {
      const { runtime } = world;
      if (!has(runtime, "resume")) return;
      const id = "3f0c5a52-7d1e-4b6e-9a43-2f6d0c1b8e77";
      const argv = runtime.launchArgs(await fullLaunch(world));
      const given = [...argv];
      const resumed = runtime.resumeArgs?.(given, id) ?? expect.fail("resume is declared and resumeArgs is missing");
      expect(resumed[0]).toBe(runtime.command);
      expect(holdsInOrder(resumed, argv), `${JSON.stringify(resumed)} holds every element of the launch argv in order`).toBe(true);
      expect(resumed.filter((arg) => arg === id)).toHaveLength(1);
      expect(given, "the argv it was given").toEqual(argv);
    },
  },
  {
    name: "ask",
    async run({ runtime, promptOf, answer }) {
      const env = { KLYRO_CONTRACT_A: "klyro-env-value-one", KLYRO_CONTRACT_B: "klyro env value two" };
      const timeoutMs = 12_345;
      await inOwnStateDir(async () => {
        for (const prompt of ["hello", "-rf /"]) {
          const calls: Parameters<Runner>[] = [];
          const run: Runner = async (...call) => {
            calls.push(call);
            return answer("klyro contract reply");
          };
          const result = await resolved("ask", () => runtime.ask(run, { prompt, model: runtime.catalog.models[0] ?? null, env, timeoutMs }));
          expect(result).toEqual({ ok: true, reply: "klyro contract reply" });
          expect(calls).toHaveLength(1);
          const [program, args, options] = calls[0] ?? expect.fail("ask ran nothing");
          expect(program).toBe(runtime.command);
          if (options?.input?.includes(prompt) !== true) expect(promptOf([program, ...args]), "the prompt, on stdin or in the argv").toBe(prompt);
          expect(options?.timeoutMs).toBe(timeoutMs);
          expect(options?.env).toMatchObject(env);
        }
        for (const code of [1, 127]) {
          const run: Runner = async () => ({ code, stdout: "", stderr: "klyro contract: it broke\n" });
          const result = await resolved("ask", () => runtime.ask(run, { prompt: "hello", model: null, env, timeoutMs }));
          if (result.ok) return expect.fail(`ask took exit code ${code} for a reply`);
          expect(result.error).toContain(runtime.command);
          expect(result.error).toMatch(new RegExp(`\\b${code}\\b`));
          for (const value of Object.values(env)) expect(result.error).not.toContain(value);
        }
      });
    },
  },
  {
    name: "hook events",
    async run({ runtime, hooks }) {
      for (const { hook, stdin, event } of hooks.samples) expect(runtime.hooks.event(hook, stdin), hook).toEqual(event);
      for (const hook of new Set([...hooks.samples.map((s) => s.hook), ...hooks.guardHooks])) {
        for (const stdin of ["", "not json", "[]", "null"]) {
          const label = `${hook} on ${JSON.stringify(stdin)}`;
          let event: HookEvent | undefined;
          expect(() => {
            event = runtime.hooks.event(hook, stdin);
          }, label).not.toThrow();
          if (hooks.guardHooks.includes(hook)) expect(event, label).toMatchObject({ kind: "tool-call" });
        }
      }
    },
  },
  {
    name: "hook replies",
    async run({ runtime, hooks }) {
      for (const hook of hooks.guardHooks) {
        for (const reason of ["not here", `Don't "do" that:\n\\ ask first`]) {
          expect(hooks.denied(runtime.hooks.reply(hook, { kind: "deny", reason })), hook).toBe(reason);
        }
        expect(runtime.hooks.reply(hook, { kind: "none" }), hook).toBe("");
      }
    },
  },
  {
    name: "screen",
    async run({ runtime: { screen }, screens }) {
      const typed = screen.typedText(screens.typed);
      expect(typeof typed, "the typed text").toBe("string");
      expect(typed).not.toBe("");
      expect(screen.typedText(screens.empty)).toBeUndefined();
      expect(screen.boxFound(screens.empty), "the empty box is found").toBe(true);
      expect(screen.boxFound(screens.typed), "the box with a typed line is found").toBe(true);
      expect(screen.boxFound(""), "no box on an empty screen").toBe(false);
      expect(screen.boxShowsMenu(screens.boxMenu)).toBe(true);
      expect(screen.boxShowsMenu(screens.empty)).toBe(false);
      expect(screen.state(screens.menu.screen)).toBe("menu");
      expect(screen.state(screens.running)).toBe("running");
      if (screens.trust !== null) expect(screen.state(screens.trust.screen)).toBe("needs-trust");
      expect(screen.menuOptions(screens.menu.screen)).toEqual(screens.menu.options);
      expect(screen.menuOptions(screens.running)).toEqual([]);
      if (screens.hidden !== null) expect(screen.peek(screens.hidden.screen)).not.toContain(screens.hidden.text);
      for (const read of ["state", "menuOptions", "typedText", "boxFound", "boxShowsMenu", "peek", "permissionPrompt", "usageLimit", "compactAsk", "statusLine"] as const) {
        expect(() => screen[read](""), read).not.toThrow();
      }
      expect(() => screen.trust.read("", "/klyro-contract", "/klyro-home", "no"), "trust.read").not.toThrow();
    },
  },
  {
    name: "trust prompt",
    async run({ runtime, screens }) {
      const { trust } = runtime.screen;
      expect(["no", "trust"], "startsOn").toContain(trust.startsOn);
      expect(new Set(trust.projectConfig).size, "projectConfig names each path once").toBe(trust.projectConfig.length);
      for (const path of trust.projectConfig) expect(path, "projectConfig holds plain paths below the folder").toMatch(/^(?!\.\.?(?:\/|$))[\w.-]+(?:\/(?!\.\.?(?:\/|$))[\w.-]+)*$/);
      if (screens.trust === null) return;
      const { screen, folder, home, clone } = screens.trust;
      const other = trust.startsOn === "no" ? "trust" : "no";
      expect(trust.projectConfig, "a runtime that asks for trust names what it loads").not.toEqual([]);
      expect(trust.read(screen, folder, home, trust.startsOn, clone)).toEqual([]);
      expect(trust.read(screen, "/klyro-contract/another-folder", home, trust.startsOn, clone), "another folder").not.toEqual([]);
      expect(trust.read(screen, folder, home, other, clone), "the cursor expected on the option it does not start on").not.toEqual([]);
      expect(trust.option).not.toBe(trust.noOption);
      for (const key of [trust.keys.toTrust, trust.keys.confirm]) expect(NAMED_KEYS).toContain(key);
    },
  },
  {
    name: "security policy",
    async run({ runtime, security }) {
      const guardOnly = policyFor("worker", false, false);
      const sandboxed = policyFor("worker", true, true);
      const mcpAddresses = security.ownMcpAddresses ?? expect.fail("the world has no reader for the MCP addresses a session does not load");
      const policies = [policyFor("manager", false, false), policyFor("triage", false, false), guardOnly, sandboxed, policyFor("worker", true, false)];
      for (const policy of policies) {
        const label = `${policy.role}, sandbox ${JSON.stringify(policy.sandbox?.failIfUnavailable ?? null)}`;
        const settings = runtime.security.render(policy);
        expect(JSON.stringify(runtime.security.render(policy)), label).toBe(JSON.stringify(settings));
        expect(mcpAddresses(settings), `${label}: Klyro's own MCP addresses`).toEqual(policy.ownMcpAddresses);
        const withoutRules = runtime.security.render({ ...policy, rules: null, sandbox: null });
        expect(mcpAddresses(withoutRules), `${label}, no rules: Klyro's own MCP addresses`).toEqual(policy.ownMcpAddresses);
        if (has(runtime, "file-deny-rules")) {
          const missing = (policy.rules ?? []).filter((rule) => !security.denies(settings, rule));
          expect(missing, `${label}: rules the settings do not deny`).toEqual([]);
          expect(security.denies(settings, NOT_DENIED), label).toBe(false);
        }
        if (has(runtime, "os-sandbox")) {
          const read = security.sandbox(settings);
          const want = policy.sandbox;
          expect(read === null ? null : { ...read, hosts: sorted(read.hosts), writable: sorted(read.writable), outside: sorted(read.outside) }, label).toEqual(
            want === null
              ? null
              : { hosts: sorted(want.allowedHosts), writable: sorted(want.writable), outside: sorted(want.outsideCommands), failIfUnavailable: want.failIfUnavailable },
          );
        }
      }
      if (has(runtime, "file-deny-rules")) {
        const settings = runtime.security.render({ ...guardOnly, rules: null });
        const denied = (guardOnly.rules ?? []).filter((rule) => security.denies(settings, rule));
        expect(denied, "rules denied by a policy without rules").toEqual([]);
      }
      expect(() => runtime.security.render({ ...sandboxed, rules: null }), "a sandbox without deny rules").toThrow();
      const reaching: SecurityPolicy = { ...sandboxed, rules: [...(sandboxed.rules ?? []), ...REACH] };
      let reached: Record<string, unknown> | undefined;
      try {
        reached = runtime.security.render(reaching);
      } catch (error) {
        expect((error as Error).message, "why it refuses a reach rule").toContain("reach");
      }
      if (reached !== undefined) {
        const settings = reached;
        expect(REACH.filter((rule) => !security.denies(settings, rule)), "reach rules the settings do not hold").toEqual([]);
        expect(REACH.filter((rule) => security.denies(runtime.security.render(sandboxed), rule)), "reach rules of a policy without them").toEqual([]);
      }
      const throughProxy = () => runtime.security.render({ ...sandboxed, sandbox: { ...(sandboxed.sandbox ?? expect.fail("no sandbox")), egressPort: 26_123 } });
      if (runtime.security.egressProxy === true) expect(JSON.stringify(throughProxy()), "the egress proxy's port").toContain("26123");
      else expect(throughProxy, "an egress proxy the runtime cannot use").toThrow();
    },
  },
  {
    name: "credential files",
    async run({ runtime }) {
      for (const path of runtime.security.credentialPaths) expect(CREDENTIAL_PATHS).toContain(path);
    },
  },
  {
    name: "probe",
    async run({ runtime, probe }) {
      const probed = (what: string, run: ProbeRun): Promise<RuntimeProbe> => resolved(`probe, ${what}`, () => runtime.probe(run));

      const ready = await probed("ready", probe.ready);
      expect(ready.installed).toBe(true);
      expect(ready.versionOk).not.toBe(false);
      expect(probe.signedOut === null ? [true, null] : [true]).toContain(ready.signedIn);

      if (probe.signedOut !== null) expect((await probed("signed out", probe.signedOut)).signedIn).toBe(false);

      const missing = await probed("not installed", async () => ({ code: 127, stdout: "", stderr: "" }));
      expect(missing).toMatchObject({ installed: false, version: null });

      const garbage = await probed("garbage", probe.garbage.run);
      expect(garbage.version).toBeNull();
      expect(garbage.signedIn).not.toBe(true);
      expect(JSON.stringify(garbage)).not.toContain(probe.garbage.marker);
    },
  },
  {
    name: "ask isolation",
    async run({ runtime }) {
      const { askIsolation } = runtime;
      if (askIsolation === undefined) return;
      const failing: Runner = async () => ({ code: 1, stdout: "", stderr: "" });
      const throwing: Runner = async () => {
        throw new Error("the CLI did not start");
      };
      await inOwnStateDir(async (stateDir) => {
        // `isolate` gave this case a fresh folder as its home.
        const paths = resolvePaths({ HOME: homedir(), KLYRO_STATE_DIR: stateDir });
        for (const run of [failing, throwing]) {
          const isolation = await resolved("askIsolation", () => askIsolation(run, {}, paths));
          expect(isolation.status).toBe("fail");
          expect(isolation.detail.trim()).not.toBe("");
        }
      });
    },
  },
  {
    name: "confined helper",
    async run({ runtime, helperAnswer, sandboxedHelper }) {
      if (!has(runtime, "helper-confinement")) return;
      const { runHelper, helperIsolation } = runtime;
      if (runHelper === undefined || helperIsolation === undefined) return expect.fail("helper-confinement is declared and runHelper or helperIsolation is missing");
      const answerOf = helperAnswer ?? expect.fail("helper-confinement is declared and the world has no helperAnswer");
      const failing: Runner = async () => ({ code: 1, stdout: "", stderr: "klyro contract: it broke\n" });
      const throwing: Runner = async () => {
        throw new Error("the CLI did not start");
      };
      await inOwnStateDir(async (stateDir) => {
        const secret = "klyro-env-value-one";
        const env = { HOME: homedir(), KLYRO_STATE_DIR: stateDir, KLYRO_CONTRACT_A: secret };
        const { signal } = new AbortController();
        const input = { command: "/klyro-contract/cli", system: "klyro contract system", prompt: "klyro contract prompt", model: null, tools: ["Read"], settingsFile: "/s.json", pluginDir: "/p", cwd: "/klyro-contract/session", env, timeoutMs: 12_345, signal };
        const calls: Parameters<Runner>[] = [];
        const run: Runner = async (...call) => {
          calls.push(call);
          return answerOf(call[1], "klyro contract reply");
        };
        sandboxedHelper?.set({ reply: "klyro contract reply", holds: true, ripgrep: true });
        expect(await resolved("runHelper", () => runHelper(run, input))).toEqual({ ok: true, reply: "klyro contract reply" });
        for (const [program, args, options] of calls) {
          expect(program).toBe(input.command);
          expect(args.join("\n")).not.toContain(input.prompt);
          expect(options?.signal).toBe(signal);
        }
        if (sandboxedHelper === undefined) {
          expect(calls.at(-1)?.[2]).toMatchObject({ cwd: input.cwd, timeoutMs: input.timeoutMs, input: input.prompt });
        } else {
          expect(sandboxedHelper.runs).toEqual([{ command: input.command, folder: input.cwd, prompt: input.prompt, signal, timeoutMs: expect.any(Number) }]);
          expect(sandboxedHelper.runs[0]?.signal).toBe(signal);
          expect(sandboxedHelper.runs[0]?.timeoutMs).toBeLessThanOrEqual(input.timeoutMs);
        }
        const paths = resolvePaths(env, homedir());
        expect((await resolved("helperIsolation", () => helperIsolation(run, env, paths))).status).toBe("ok");
        const failed = await resolved("runHelper", () => runHelper(failing, input));
        if (failed.ok) return expect.fail("runHelper took a failing CLI for a reply");
        expect(failed.error).toContain(input.command);
        expect(failed.error).not.toContain(secret);
        const failsOn = async (broken: Runner) => {
          const isolation = await resolved("helperIsolation", () => helperIsolation(broken, env, paths));
          expect(isolation.status).toBe("fail");
          expect(isolation.detail.trim()).not.toBe("");
        };
        if (sandboxedHelper === undefined) {
          for (const broken of [failing, throwing]) await failsOn(broken);
          return;
        }
        // Its check starts nothing through a Runner, so a broken one proves nothing.
        for (const scene of [{ holds: false, ripgrep: true }, { holds: true, ripgrep: false }]) {
          sandboxedHelper.set({ reply: "", ...scene });
          await failsOn(run);
        }
      });
    },
  },
  {
    name: "delivery",
    async run({ runtime: { delivery } }) {
      const additions = "klyro contract addition 5f1c";
      const agent = (await readAgents(PLUGIN))[0] ?? expect.fail("the plugin ships no helper agent");
      for (const overrides of [new Map<string, DeliveryOverride>(), new Map<string, DeliveryOverride>([[agent.name, { additions }]])]) {
        await inTempDir(async (stateDir) => {
          await writeFile(join(stateDir, "kept.txt"), "kept");
          const input = () => deliveryInput(stateDir, overrides);
          const before = await filesUnder(stateDir);
          const planned = await delivery.plan(input);
          expect(await filesUnder(stateDir), "the state folder after plan").toEqual(before);
          const { pluginDir } = await delivery.prepare(input, { inUse: [], now: 0 });
          expect(pluginDir).toBe(planned.pluginDir);
          if (pluginDir === null) return;
          expect(await stat(pluginDir).then((s) => s.isDirectory(), () => false), `${pluginDir} is a folder`).toBe(true);
          if (overrides.size > 0) {
            const texts = [...(await filesUnder(pluginDir)).values()];
            expect(texts.some((text) => text.includes(additions)), "a file with the owner's addition").toBe(true);
          }
        });
      }
      if (delivery.rulesAppendix !== null) {
        const rules = await filesUnder(join(PLUGIN, "rules"));
        expect([...rules.keys()]).toContain(delivery.rulesAppendix);
      }
    },
  },
  {
    name: "session environment",
    async run({ runtime }) {
      const { sessionEnv } = runtime;
      if (sessionEnv === undefined) return;
      await inTempDir(async (dir) => {
        const stateDir = join(dir, "state");
        const first = sessionEnv(stateDir);
        // A start creates files there, and a later check compares with what the start recorded.
        await mkdir(join(stateDir, "sessions"), { recursive: true });
        expect(sessionEnv(stateDir), "the same variables again").toEqual(first);
        for (const [name, value] of Object.entries(first)) {
          expect(name, "a variable name").toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
          expect(name, "a variable that is not Klyro's").not.toMatch(/^(KLYRO_.*|PATH|HOME|COMPOSE_PROJECT_NAME)$/);
          expect(typeof value, name).toBe("string");
        }
      });
    },
  },
  {
    name: "transcripts",
    async run({ runtime, transcripts }) {
      if (!has(runtime, "transcripts-with-usage")) return;
      const writer = transcripts ?? expect.fail("transcripts-with-usage is declared and the world has no transcripts");
      await inTempDir(async (home) => {
        const cwd = join(home, "project");
        const elsewhere = join(home, "elsewhere");
        await mkdir(cwd);
        await mkdir(elsewhere);
        const { env, path, id } = await writer.write(home, cwd, { input: 11, output: 7 });
        const source = runtime.transcripts?.(env, home) ?? expect.fail("transcripts-with-usage is declared and transcripts is missing");

        const folder = source.folderOf(cwd);
        const folders = await source.folders();
        expect("names" in folders ? folders.names : folders.unavailable).toContain(folder);
        const files = await source.list(folder);
        expect(files).toHaveLength(1);
        expect(files[0]).toMatchObject({ helper: false, session: id });

        const lines = source.usageLines(`${await readFile(path, "utf8")}\nnot json\n`);
        const usage = lines.flatMap((line) => (line.usage !== undefined ? [line.usage] : []));
        expect(usage).toHaveLength(1);
        expect(usage[0]).toMatchObject({ input: 11, output: 7 });

        expect(await source.conversation(path, cwd)).toEqual({ id });
        expect(await source.conversation(path, elsewhere)).toHaveProperty("fail");
      });
    },
  },
];

/** What starts a process; a test file's mock of `node:child_process` replaces each. */
const STARTS = ["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"] as const;

/** A running isolation: what got out of it so far, and its end. */
export interface Isolation {
  /** Each process started, network call made and file left behind. */
  escapes(): Promise<string[]>;
  stop(): Promise<void>;
}

/** Gives a case two fresh folders as HOME and TMPDIR and a `fetch` that throws, and watches the mocked `node:child_process`. */
export async function isolate(): Promise<Isolation> {
  for (const name of STARTS) {
    if (!vi.isMockFunction(childProcess[name])) expect.fail(`${name} is real: mock node:child_process in the test file, as test/runtime-contract.test.ts does`);
    vi.mocked(childProcess[name]).mockClear();
  }
  const root = await mkdtemp(join(tmpdir(), "klyro-runtime-isolated-"));
  const folders = { HOME: join(root, "home"), TMPDIR: join(root, "tmp") };
  const fetched = vi.fn(() => {
    throw new Error("a runtime contract case reached the network");
  });
  for (const [name, folder] of Object.entries(folders)) {
    await mkdir(folder);
    vi.stubEnv(name, folder);
  }
  vi.stubGlobal("fetch", fetched);
  return {
    async escapes() {
      const found = STARTS.filter((name) => vi.mocked(childProcess[name]).mock.calls.length > 0).map((name) => `called ${name}`);
      if (fetched.mock.calls.length > 0) found.push("called fetch");
      for (const [name, folder] of Object.entries(folders)) found.push(...(await readdir(folder)).map((file) => `left ${file} in ${name}`));
      return found;
    },
    async stop() {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** Isolates every test of the describe it is called in, and fails each one that something got out of. */
export function isolateEach(): void {
  let isolation: Isolation | undefined;
  beforeEach(async () => {
    isolation = await isolate();
  });
  afterEach(async () => {
    const escapes = await isolation?.escapes();
    await isolation?.stop();
    isolation = undefined;
    expect(escapes).toEqual([]);
  });
}

/** The cases a runtime that answers one-shot asks only still owes; the others need a session member it refuses. */
export const ONE_SHOT_CASES: readonly RuntimeCase[] = casesNamed(["identity", "capabilities match members", "credential files", "probe", "ask isolation", "confined helper"]);

/** The cases with these names; a renamed case must not leave a list unseen, so a name without one throws. */
export function casesNamed(names: readonly string[]): readonly RuntimeCase[] {
  const missing = names.filter((name) => !RUNTIME_CASES.some((c) => c.name === name));
  if (missing.length > 0) throw new Error(`the list names ${names.length} cases, but the contract has none called ${missing.join(", ")}`);
  return RUNTIME_CASES.filter((c) => names.includes(c.name));
}

/** One describe per runtime, one test per case, each on a fresh world and isolated. */
export function runtimeContract(label: string, make: () => RuntimeWorld | Promise<RuntimeWorld>, cases: readonly RuntimeCase[] = RUNTIME_CASES): void {
  describe(label, () => {
    isolateEach();
    for (const c of cases) {
      it(c.name, async () => {
        await c.run(await make());
      });
    }
  });
}
