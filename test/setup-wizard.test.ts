import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Child, findOnPath, ownerPath, type Prompt, StoppedError, Terminal } from "../src/setup/terminal.js";
import { parseConfig } from "../src/config.js";
import { codexRuntime } from "../src/runtimes/codex/index.js";
import { runtimesWithNeeds } from "../src/runtimes/session-needs.js";
import { type Captured, runWizard, TOOLS, TOOLS_AFTER_RUNTIMES, TOOLS_BEFORE_RUNTIMES, type StepResult, summary, type WizardDeps, type WizardState } from "../src/setup/wizard.js";
import { tempDir } from "./helpers.js";

const BIN = "/clone/dist/bin.js";

interface Script {
  /** Answers to ask(), in order; a missing one fails the test. */
  readonly asks?: string[];
  /** Answers to confirm(), in order; undefined takes the question's default. */
  readonly confirms?: Array<boolean | undefined>;
  readonly platform?: NodeJS.Platform;
  /** Programs that are not installed. */
  readonly missing?: string[];
  readonly state?: Partial<WizardState>;
  readonly stateDir?: string;
  /** What `codex --version` and `codex login status` print. */
  readonly codex?: { readonly version: string; readonly login: string };
  /** Called at each ask(), before it is answered. */
  readonly onAsk?: () => Promise<void>;
  /** Exit codes of interactive programs, by "program arg0". */
  readonly exits?: Record<string, number>;
  readonly ghSignedIn?: boolean;
  readonly dirty?: boolean;
  readonly node?: string;
  /** What each `claude auth status --json` prints, in order; the last one repeats. Default: signed in. */
  readonly claudeAuth?: string[];
}

function harness(script: Script = {}) {
  const asks = [...(script.asks ?? [])];
  const confirms = [...(script.confirms ?? [])];
  const said: string[] = [];
  const asked: string[] = [];
  const ran: string[] = [];
  const interactive: string[] = [];
  const configSet: string[] = [];
  /** Questions the script did not expect; the wizard turns a throwing step into "attention", so these are kept here. */
  const unexpected: string[] = [];
  const missing = new Set(script.missing ?? []);
  const claudeAuth = [...(script.claudeAuth ?? ['{"loggedIn":true}'])];

  const captured = (code: number, stdout = "", stderr = ""): Captured => ({ code, stdout, stderr });
  // By default the machine is already set up: linked, installed, a passkey, no Tailscale.
  const state: WizardState = {
    settings: async () => ({ timeZone: "Europe/Sofia", maxWorkingSessions: 3, inboxPort: 6767, remoteEnabled: false }),
    passkeyRegistered: async () => true,
    signInOn: async () => true,
    jobsInstalled: async () => true,
    tracks: async () => [],
    klyroOnPath: async () => BIN,
    portFree: async () => true,
    tailscale: async () => undefined,
    runtimes: async () => runtimesWithNeeds(parseConfig({})),
    ...script.state,
  };
  const deps: WizardDeps = {
    platform: script.platform ?? "darwin",
    cloneDir: "/clone",
    klyroBin: BIN,
    stateDir: script.stateDir ?? "/klyro-test/state",
    node: "/usr/local/bin/node",
    io: {
      say: (text) => said.push(text),
      ask: async (question, fallback) => {
        asked.push(question);
        await script.onAsk?.();
        if (asks.length === 0) {
          unexpected.push(question);
          throw new Error(`unexpected question: ${question}`);
        }
        const answer = asks.shift() as string;
        return answer === "" ? (fallback ?? "") : answer;
      },
      confirm: async (question, fallback) => {
        asked.push(question);
        if (confirms.length === 0) {
          unexpected.push(question);
          throw new Error(`unexpected confirm: ${question}`);
        }
        return confirms.shift() ?? fallback;
      },
    },
    run: async (program, args) => {
      ran.push([program, ...args].join(" "));
      if (missing.has(program)) return captured(127);
      if (program === "gh" && args[0] === "auth") return captured(script.ghSignedIn === false ? 1 : 0);
      if (program === "node") return captured(0, `${script.node ?? "v26.1.0"}\n`);
      if (program === "claude" && args[0] === "--version") return captured(0, "2.1.350 (Claude Code)\n");
      if (program === "claude" && args[0] === "auth") return captured(0, (claudeAuth.length > 1 ? claudeAuth.shift() : claudeAuth[0]) ?? "");
      if (program === "codex" && script.codex !== undefined) return captured(0, args[0] === "--version" ? script.codex.version : script.codex.login);
      if (program === "git" && args.includes("status")) return captured(0, script.dirty === true ? " M src/a.ts\n" : "");
      return captured(0);
    },
    interactive: async (program, args) => {
      interactive.push([program, ...args].join(" "));
      if (program === "brew") for (const name of args.slice(1)) missing.delete(name);
      return script.exits?.[`${program} ${args[0] ?? ""}`] ?? 0;
    },
    klyro: async (args) => {
      if (args[0] === "config" && args[1] === "set") configSet.push(`${args[2]}=${args[3]}`);
      if (args[0] === "inbox" && args[1] === "url") return captured(0, "http://localhost:6767/inbox\n");
      return captured(0);
    },
    klyroInteractive: async (args) => {
      interactive.push(["klyro", ...args].join(" "));
      return script.exits?.[`klyro ${args[0] ?? ""}`] ?? 0;
    },
    state,
  };
  const outcome = (results: StepResult[], step: string) => results.find((r) => r.step === step)?.outcome;
  /** Runs the wizard and checks every scripted answer was asked for. */
  const go = async () => {
    const results = await runWizard(deps);
    expect(unexpected).toEqual([]);
    expect({ asks: asks.length, confirms: confirms.length }).toEqual({ asks: 0, confirms: 0 });
    return results;
  };
  return { deps, said, asked, ran, interactive, configSet, outcome, go };
}

// The real Codex runtime; the tests of its sessions give it the last capability it lacks.
vi.mock("../src/runtimes/codex/index.js", async (original) => {
  const real = await original<typeof import("../src/runtimes/codex/index.js")>();
  return { ...real, codexRuntime: vi.fn(real.codexRuntime) };
});

/** Settings kept (three asks), and the track skipped (one ask). */
const KEEP_ALL = ["", "", "", ""];

describe("setup wizard", () => {
  it("changes nothing on a machine that is already set up", async () => {
    // The one confirm: reinstall the jobs, default no.
    const h = harness({ asks: KEEP_ALL, confirms: [undefined] });
    const results = await h.go();
    expect(h.configSet).toEqual([]);
    expect(h.interactive).toEqual(["klyro doctor"]);
    expect(h.outcome(results, "Scheduled jobs")).toBe("done");
    expect(h.outcome(results, "Passkey")).toBe("done");
    expect(h.outcome(results, "Phone over Tailscale")).toBe("skipped");
  });

  it("offers brew for missing tools only on macOS", async () => {
    const mac = harness({ missing: ["tmux", "gitleaks"], asks: KEEP_ALL, confirms: [true, undefined] });
    const results = await mac.go();
    expect(mac.interactive).toContain("brew install tmux gitleaks");
    expect(mac.outcome(results, "Tools")).toBe("done");

    const linux = harness({ platform: "linux", missing: ["tmux"], asks: KEEP_ALL, confirms: [undefined] });
    const linuxResults = await linux.go();
    expect(linux.interactive.some((line) => line.startsWith("brew"))).toBe(false);
    expect(linux.said).toContain("missing: tmux (install tmux with your package manager)");
    expect(linux.outcome(linuxResults, "Tools")).toBe("attention");
  });

  it("never offers brew for claude, which has no formula here", async () => {
    const h = harness({ missing: ["claude"], asks: KEEP_ALL, confirms: [undefined] });
    const results = await h.go();
    expect(h.interactive.some((line) => line.startsWith("brew"))).toBe(false);
    expect(results[0]).toMatchObject({ outcome: "attention", detail: "claude" });
  });

  it("offers claude auth login when Claude Code is not signed in, and flags it while it stays signed out", async () => {
    const h = harness({ claudeAuth: ['{"loggedIn":false}'], asks: KEEP_ALL, confirms: [true, undefined] });
    const results = await h.go();
    expect(h.interactive).toContain("claude auth login");
    expect(h.ran.filter((line) => line === "claude auth status --json")).toHaveLength(2);
    expect(results[0]).toMatchObject({ outcome: "attention", detail: "claude is not signed in" });
  });

  it("clears the sign-in problem once claude auth login signs in", async () => {
    const h = harness({ claudeAuth: ['{"loggedIn":false}', '{"loggedIn":true}'], asks: KEEP_ALL, confirms: [true, undefined] });
    const results = await h.go();
    expect(h.interactive).toContain("claude auth login");
    expect(results[0]).toMatchObject({ outcome: "done" });
  });

  it("still flags a Claude Code that is too old after the owner signs in", async () => {
    const h = harness({ claudeAuth: ['{"loggedIn":false}', '{"loggedIn":true}'], asks: KEEP_ALL, confirms: [true, undefined] });
    const run = h.deps.run;
    const deps = { ...h.deps, run: async (program: string, args: readonly string[]) => (program === "claude" && args[0] === "--version" ? { code: 0, stdout: "2.1.200 (Claude Code)", stderr: "" } : run(program, args)) };
    const results = await runWizard(deps);
    expect(h.interactive).toContain("claude auth login");
    expect(results[0]).toMatchObject({ outcome: "attention", detail: "Claude Code 2.1.200 is too old: Klyro needs 2.1.314 or newer" });
  });

  it("notes a Claude Code that cannot say whether it is signed in after the sign-in", async () => {
    const h = harness({ claudeAuth: ['{"loggedIn":false}', "error: unknown command 'auth'"], asks: KEEP_ALL, confirms: [true, undefined] });
    const results = await h.go();
    expect(results[0]).toMatchObject({ outcome: "done" });
    expect(h.said).toContain("Claude Code 2.1.350: could not tell whether it is signed in");
  });

  it("notes a Claude Code whose version it cannot read, without a problem", async () => {
    const h = harness({ asks: KEEP_ALL, confirms: [undefined] });
    const run = h.deps.run;
    const deps = { ...h.deps, run: async (program: string, args: readonly string[]) => (program === "claude" && args[0] === "--version" ? { code: 0, stdout: "Claude Code", stderr: "" } : run(program, args)) };
    const results = await runWizard(deps);
    expect(results[0]).toMatchObject({ outcome: "done" });
    expect(h.said).toContain("Claude Code (version unknown): could not read its version, so could not tell whether it is 2.1.314 or newer");
  });

  it("checks the AI runtimes after tmux and before gitleaks, every tool on one side", () => {
    expect(TOOLS_BEFORE_RUNTIMES.at(-1)?.name).toBe("tmux");
    expect(TOOLS_AFTER_RUNTIMES.map((tool) => tool.name)).toEqual(["gitleaks"]);
    expect(TOOLS).toEqual([...TOOLS_BEFORE_RUNTIMES, ...TOOLS_AFTER_RUNTIMES]);
  });

  it("does not run claude auth login when the owner says no", async () => {
    const h = harness({ claudeAuth: ['{"loggedIn":false}'], asks: KEEP_ALL, confirms: [false, undefined] });
    const results = await h.go();
    expect(h.interactive.some((line) => line.startsWith("claude"))).toBe(false);
    expect(results[0]).toMatchObject({ outcome: "attention", detail: "claude is not signed in" });
  });

  it("asks once about a command two runtime ids share", async () => {
    const config = parseConfig({ runtimes: { cc2: { kind: "claude-code" } }, sessions: { worker: { runtime: "cc2" } } });
    const h = harness({
      claudeAuth: ['{"loggedIn":false}'],
      asks: KEEP_ALL,
      confirms: [false, undefined],
      state: { runtimes: async () => runtimesWithNeeds(config) },
    });
    const results = await h.go();
    expect(h.ran.filter((line) => line === "claude --version")).toHaveLength(1);
    expect(results[0]).toMatchObject({ outcome: "attention", detail: "claude is not signed in" });
  });

  it("offers the sign-in of a second Claude Code only a worker uses", async () => {
    const config = parseConfig({ runtimes: { cc2: { kind: "claude-code", command: "claude" }, main: { kind: "claude-code", command: "/x/claude" } }, defaultRuntime: "main", sessions: { worker: { runtime: "cc2" } } });
    const h = harness({
      claudeAuth: ['{"loggedIn":false}'],
      asks: KEEP_ALL,
      confirms: [true, undefined],
      state: { runtimes: async () => runtimesWithNeeds(config).filter(({ runtime }) => runtime.id === "cc2") },
    });
    const results = await h.go();
    expect(h.interactive).toContain("claude auth login");
    expect(results[0]).toMatchObject({ outcome: "attention", detail: "claude is not signed in" });
  });

  describe("the sessions of a worker on Codex", () => {
    const made = vi.mocked(codexRuntime);
    const real = made.getMockImplementation() ?? expect.fail("no real runtime");
    const SIGNED_OUT = "Klyro's Codex CLI sessions are not signed in";
    const READY = { version: "codex-cli 0.180.0", login: "Not logged in" };
    const WORKER = { runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx" } } };
    let stateDir: string;
    let home: string;
    beforeAll(() => {
      made.mockImplementation((...args) => {
        const runtime = real(...args);
        return { ...runtime, capabilities: new Set([...runtime.capabilities, "pre-tool-hook"]) };
      });
    });
    afterAll(() => {
      made.mockImplementation(real);
    });
    beforeEach(async () => {
      stateDir = await realpath(await tempDir());
      home = join(stateDir, "codex-home");
      await mkdir(home);
    });
    const signIn = () => writeFile(join(home, "auth.json"), "made up");
    const wizard = (config: unknown, script: Script = {}) =>
      harness({ stateDir, codex: READY, asks: KEEP_ALL, confirms: [undefined], state: { runtimes: async () => runtimesWithNeeds(parseConfig(config)) }, ...script });
    /** Nothing of Codex was started but the two reads of the probe. */
    const expectNoSignIn = (h: ReturnType<typeof harness>) => {
      expect(h.interactive).toEqual(["klyro doctor"]);
      expect(new Set(h.ran.filter((line) => line.startsWith("codex")))).toEqual(new Set(["codex --version", "codex login status"]));
    };

    it("says the text and the command, and is done once the owner signed in elsewhere", async () => {
      const h = wizard(WORKER, { asks: ["", ...KEEP_ALL], onAsk: signIn });
      const results = await h.go();
      expect(h.said.filter((line) => line.startsWith(SIGNED_OUT))).toEqual([expect.stringContaining(`\n  CODEX_HOME=${home} codex login`)]);
      expect(results[0]).toMatchObject({ outcome: "done" });
      expectNoSignIn(h);
      expect(h.asked.join("\n")).not.toContain("codex login");
    });

    it("asks once and keeps the problem while there is no sign-in", async () => {
      const h = wizard(WORKER, { asks: ["", ...KEEP_ALL] });
      expect((await h.go())[0]).toMatchObject({ outcome: "attention", detail: SIGNED_OUT });
      expect(h.asked.filter((question) => question.startsWith("Is that done?"))).toHaveLength(1);
      expectNoSignIn(h);
    });

    it("says only that Codex is missing while it is not installed, and asks nothing about its sessions", async () => {
      const h = harness({ stateDir, asks: KEEP_ALL, confirms: [undefined], missing: ["codex"], state: { runtimes: async () => runtimesWithNeeds(parseConfig(WORKER)) } });
      expect((await h.go())[0]).toMatchObject({ outcome: "attention", detail: "codex" });
      expect(h.said.join("\n")).not.toContain(SIGNED_OUT);
      expect(h.asked.join("\n")).not.toContain("Is that done?");
    });

    it("only says that it cannot tell", async () => {
      await mkdir(join(home, "auth.json"));
      const h = wizard(WORKER);
      expect((await h.go())[0]).toMatchObject({ outcome: "done" });
      expect(h.said).toContain("could not tell whether Klyro's Codex CLI sessions are signed in (not a file)");
      expectNoSignIn(h);
    });

    it("keeps a version too old for sessions as a problem, with the runtime's own text only while something else uses it", async () => {
      await signIn();
      const sessions = (version: string) => `Codex CLI ${version} is too old for sessions: Klyro needs 0.180.0 or newer`;
      const old = (version: string, config: unknown = WORKER) => wizard(config, { codex: { version: `codex-cli ${version}`, login: "Logged in using ChatGPT" } });
      expect((await old("0.179.9").go())[0]).toMatchObject({ outcome: "attention", detail: sessions("0.179.9") });
      expect((await old("0.146.0").go())[0]?.detail).toBe(sessions("0.146.0"));
      expect((await old("0.146.0", { ...WORKER, inbox: { blindPickRuntime: "cx" } }).go())[0]?.detail).toBe(`Codex CLI 0.146.0 is too old: Klyro needs 0.147.0 or newer; ${sessions("0.146.0")}`);
    });

    // The worker's id comes first, then last: the order of the ids must not decide.
    it.each([["a", "b"], ["b", "a"]])("runs both checks for one command under two ids, the worker's %s and the blind pick's %s", async (worker, pick) => {
      const config = { runtimes: { a: { kind: "codex" }, b: { kind: "codex" } }, sessions: { worker: { runtime: worker } }, inbox: { blindPickRuntime: pick } };
      const h = wizard(config, { asks: ["", ...KEEP_ALL], confirms: [false, undefined] });
      const results = await h.go();
      expect(h.asked[0]).toContain("Run `codex login` now?");
      expect(h.said.some((line) => line.startsWith(SIGNED_OUT))).toBe(true);
      expect(results[0]).toMatchObject({ outcome: "attention", detail: `codex is not signed in; ${SIGNED_OUT}` });
      expect(h.ran.filter((line) => line === "codex --version")).toHaveLength(1);
    });
  });

  it("never prints what claude auth status says about the account", async () => {
    const h = harness({ claudeAuth: ['{"loggedIn":true,"email":"a@b.c"}'], asks: KEEP_ALL, confirms: [undefined] });
    const results = await h.go();
    expect(results[0]).toMatchObject({ outcome: "done" });
    expect(h.said.join("\n")).not.toContain("a@b.c");
  });

  it("notes a Claude Code that cannot say whether it is signed in, and flags one that is too old", async () => {
    const unknown = harness({ claudeAuth: ["error: unknown command 'auth'"], asks: KEEP_ALL, confirms: [undefined] });
    expect((await unknown.go())[0]).toMatchObject({ outcome: "done" });
    expect(unknown.said).toContain("Claude Code 2.1.350: could not tell whether it is signed in");
    const old = harness({ asks: KEEP_ALL, confirms: [undefined] });
    const run = old.deps.run;
    const deps = { ...old.deps, run: async (program: string, args: readonly string[]) => (program === "claude" && args[0] === "--version" ? { code: 0, stdout: "2.1.200 (Claude Code)", stderr: "" } : run(program, args)) };
    const results = await runWizard(deps);
    expect(results[0]).toMatchObject({ outcome: "attention", detail: "Claude Code 2.1.200 is too old: Klyro needs 2.1.314 or newer" });
  });

  it("names why a local runtime is not ready, and asks for no sign-in", async () => {
    const config = parseConfig({ runtimes: { flint: { kind: "local-pi", local: { server: "rec", model: "flint" } } }, inbox: { blindPickRuntime: "flint" } });
    const h = harness({ platform: "linux", asks: KEEP_ALL, confirms: [undefined], state: { runtimes: async () => runtimesWithNeeds(config).filter(({ runtime }) => runtime.id === "flint") } });
    await runWizard(h.deps);
    expect(h.said.join("\n")).toContain("Local Pi is not ready: `rec status` gave an answer Klyro cannot read");
    expect(h.said.join("\n")).not.toContain("signed in");
  });

  it("checks the configured runtime command, after tmux and before gitleaks", async () => {
    const custom = runtimesWithNeeds(parseConfig({ runtimes: { "claude-code": { kind: "claude-code", command: "/opt/my cc/cl'aude;x" } } }));
    const h = harness({ missing: ["/opt/my cc/cl'aude;x"], platform: "linux", asks: KEEP_ALL, confirms: [undefined], state: { runtimes: async () => custom } });
    const results = await h.go();
    expect(h.ran).toContain("/opt/my cc/cl'aude;x --version");
    expect(h.ran.some((line) => line.startsWith("claude "))).toBe(false);
    expect(h.said).toContain("missing: /opt/my cc/cl'aude;x (install Claude Code: https://docs.claude.com/en/docs/claude-code/setup)");
    expect(results[0]).toMatchObject({ outcome: "attention", detail: "/opt/my cc/cl'aude;x" });
    const order = harness({ missing: ["tmux", "claude", "gitleaks"], platform: "linux", asks: KEEP_ALL, confirms: [undefined] });
    expect((await order.go())[0]?.detail).toBe("tmux; claude; gitleaks");
  });

  it("offers gh auth login when gh is not signed in", async () => {
    const h = harness({ ghSignedIn: false, asks: KEEP_ALL, confirms: [true, undefined] });
    const results = await h.go();
    expect(h.interactive).toContain("gh auth login");
    expect(results[0]?.detail).toContain("gh is not signed in");
  });

  it("flags a node on PATH older than 26", async () => {
    const h = harness({ node: "v22.11.0", asks: KEEP_ALL, confirms: [undefined] });
    const results = await h.go();
    expect(results[0]).toMatchObject({ outcome: "attention" });
    expect(results[0]?.detail).toContain("older than 26");
  });

  it("warns about a clone with local changes", async () => {
    const h = harness({ dirty: true, asks: KEEP_ALL, confirms: [undefined] });
    expect(h.outcome(await h.go(), "Clone")).toBe("attention");
  });

  it("runs npm link only when klyro on PATH is not this clone", async () => {
    let linked = false;
    const h = harness({ asks: KEEP_ALL, confirms: [true, undefined], state: { klyroOnPath: async () => (linked ? BIN : "/old/klyro/dist/bin.js") } });
    const interactive = h.deps.interactive;
    h.deps.interactive = async (program, args, options) => {
      if (program === "npm") linked = true;
      return interactive(program, args, options);
    };
    const results = await h.go();
    expect(h.interactive).toContain("npm link");
    expect(h.outcome(results, "klyro on PATH")).toBe("done");
  });

  it("reports a failed npm link with its exit code", async () => {
    const h = harness({ asks: KEEP_ALL, confirms: [true, undefined], exits: { "npm link": 243 }, state: { klyroOnPath: async () => undefined } });
    const results = await h.go();
    expect(results.find((r) => r.step === "klyro on PATH")).toMatchObject({ outcome: "attention", detail: "`npm link` exited with 243" });
  });

  it("writes only the settings the owner changed, and re-asks a bad value", async () => {
    const h = harness({ asks: ["Mars/Base", "America/New_York", "40", "5", "", ""], confirms: [undefined] });
    await h.go();
    expect(h.configSet).toEqual(["timeZone=America/New_York", "maxWorkingSessions=5"]);
    expect(h.said).toContain('"Mars/Base" is not an IANA time zone');
    expect(h.said).toContain("use a whole number from 1 to 20");
  });

  it("suggests the next free port when the inbox port is taken and the inbox is not installed", async () => {
    const h = harness({ asks: KEEP_ALL, confirms: [false], state: { jobsInstalled: async () => false, portFree: async (port) => port !== 6767 } });
    await h.go();
    expect(h.configSet).toEqual(["inbox.port=6768"]);
  });

  it("keeps the inbox port the installed inbox itself listens on", async () => {
    const h = harness({ asks: KEEP_ALL, confirms: [undefined], state: { portFree: async () => false } });
    await h.go();
    expect(h.configSet).toEqual([]);
  });

  it("reinstalls the jobs by default after the inbox port changed", async () => {
    const h = harness({ asks: ["", "", "6800", ""], confirms: [undefined] });
    const results = await h.go();
    expect(h.configSet).toEqual(["inbox.port=6800"]);
    expect(h.interactive).toContain("klyro install");
    expect(h.outcome(results, "Scheduled jobs")).toBe("done");

    const declined = harness({ asks: ["", "", "6800", ""], confirms: [false] });
    expect(declined.outcome(await declined.go(), "Scheduled jobs")).toBe("attention");
  });

  it("installs the jobs on a fresh machine by default", async () => {
    const h = harness({ asks: KEEP_ALL, confirms: [undefined], state: { jobsInstalled: async () => false } });
    const results = await h.go();
    expect(h.interactive).toContain("klyro install");
    expect(h.outcome(results, "Scheduled jobs")).toBe("done");
  });

  it("stops after a failing doctor when the owner says so", async () => {
    const h = harness({ asks: ["", "", ""], confirms: [undefined, false], exits: { "klyro doctor": 1 } });
    const results = await h.go();
    expect(results.map((r) => r.step)).toEqual(["Tools", "Clone", "klyro on PATH", "Settings", "Scheduled jobs", "Doctor"]);
  });

  it("turns a step that throws into a step that needs attention and goes on", async () => {
    const h = harness({
      asks: [""],
      confirms: [undefined],
      state: {
        settings: async () => {
          throw new Error("config.json: not valid JSON");
        },
      },
    });
    const results = await h.go();
    expect(results.find((r) => r.step === "Settings")).toMatchObject({ outcome: "attention", detail: "config.json: not valid JSON" });
    expect(results).toHaveLength(9);
  });

  it("lets the owner stopping the wizard end it", async () => {
    const h = harness();
    h.deps.io.ask = async () => {
      const error = new Error("setup stopped");
      error.name = "StoppedError";
      throw error;
    };
    await expect(runWizard(h.deps)).rejects.toThrow("setup stopped");
  });

  it("waits for the passkey and lets the owner skip it", async () => {
    const h = harness({ asks: ["", "", "", "", "skip", ""], confirms: [undefined, true], state: { passkeyRegistered: async () => false, signInOn: async () => false } });
    const results = await h.go();
    expect(h.ran).toContain("open http://localhost:6767/inbox");
    expect(h.said).toContain("No passkey is registered yet.");
    expect(h.outcome(results, "Passkey")).toBe("skipped");
    expect(h.said.join("\n")).not.toMatch(/one-time code|klyro identity/);
  });

  describe("while the page asks for a sign-in", () => {
    /** The passkey step with no passkey: the jobs, the code and the page are confirmed or not, then the passkey is skipped. */
    const step = async (runCode: boolean, exits: Record<string, number> = {}) => {
      const h = harness({ asks: ["", "", "", "skip", ""], confirms: [undefined, runCode, true], exits, state: { passkeyRegistered: async () => false } });
      const order: string[] = [];
      const { klyroInteractive, run } = h.deps;
      const deps: WizardDeps = {
        ...h.deps,
        klyroInteractive: (args) => {
          order.push(`klyro ${args.join(" ")}`);
          return klyroInteractive(args);
        },
        run: (program, args, options) => {
          if (program === "open") order.push("open");
          return run(program, args, options);
        },
      };
      const results = await runWizard(deps);
      expect(h.said.join("\n")).toContain("asks for a one-time code");
      expect(h.outcome(results, "Passkey")).toBe("skipped");
      return { said: h.said.join("\n"), order: order.filter((o) => o !== "klyro doctor") };
    };
    const later = "Run `klyro identity code` in another terminal";

    it("runs the code command on the owner's terminal before it opens the page", async () => {
      const { said, order } = await step(true);
      expect(order).toEqual(["klyro identity code", "open"]);
      expect(said).not.toContain(later);
    });

    it("names the command and goes on after a no, and after a command that failed", async () => {
      const no = await step(false);
      expect(no.order).toEqual(["open"]);
      expect(no.said).toContain(later);
      const failed = await step(true, { "klyro identity": 1 });
      expect(failed.order).toEqual(["klyro identity code", "open"]);
      expect(failed.said).toContain(later);
    });

    it("with a passkey, names the command and runs nothing; with sign-in off it says nothing", async () => {
      const on = harness({ asks: KEEP_ALL, confirms: [undefined] });
      expect(on.outcome(await on.go(), "Passkey")).toBe("done");
      expect(on.said.join("\n")).toContain("may need a one-time code: run `klyro identity code`");
      expect(on.interactive).toEqual(["klyro doctor"]);
      const off = harness({ asks: KEEP_ALL, confirms: [undefined], state: { signInOn: async () => false } });
      expect(off.outcome(await off.go(), "Passkey")).toBe("done");
      expect(off.said.join("\n")).not.toMatch(/one-time code|klyro identity/);
    });
  });

  it("refuses a track that is not an issue, then adds one and starts its manager", async () => {
    const h = harness({ asks: ["", "", "", "not-an-issue", "https://github.com/acme/app/issues/7"], confirms: [undefined, true] });
    const results = await h.go();
    expect(h.said.some((line) => line.includes('"not-an-issue" is not an issue'))).toBe(true);
    expect(h.interactive).toContain("klyro track add acme/app#7");
    expect(h.interactive).toContain("klyro session start manager acme/app#7");
    expect(h.outcome(results, "Track")).toBe("done");
  });

  it("sets up Tailscale only when asked, then offers enrollment", async () => {
    const tailscale = async () => "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
    const h = harness({ asks: KEEP_ALL, confirms: [undefined, true, true], state: { tailscale } });
    const results = await h.go();
    expect(h.interactive).toContain("klyro remote setup");
    expect(h.interactive).toContain("klyro remote enroll");
    expect(h.outcome(results, "Phone over Tailscale")).toBe("done");

    const off = harness({ asks: KEEP_ALL, confirms: [undefined, undefined], state: { tailscale } });
    const offResults = await off.go();
    expect(off.interactive.some((line) => line.startsWith("klyro remote"))).toBe(false);
    expect(off.outcome(offResults, "Phone over Tailscale")).toBe("skipped");

    const failed = harness({ asks: KEEP_ALL, confirms: [undefined, true], exits: { "klyro remote": 1 }, state: { tailscale } });
    expect(failed.outcome(await failed.go(), "Phone over Tailscale")).toBe("attention");
  });

  it("shows the remote status when remote access is already on", async () => {
    const h = harness({
      asks: KEEP_ALL,
      confirms: [undefined],
      state: {
        tailscale: async () => "tailscale",
        settings: async () => ({ timeZone: "Europe/Sofia", maxWorkingSessions: 3, inboxPort: 6767, remoteEnabled: true }),
      },
    });
    const results = await h.go();
    expect(h.interactive).toContain("klyro remote status");
    expect(h.outcome(results, "Phone over Tailscale")).toBe("done");
  });

  it("summarises each step", () => {
    expect(summary([{ step: "Tools", outcome: "done", detail: "all tools found" }, { step: "Passkey", outcome: "attention", detail: "none" }])).toBe(
      "Summary:\n  ok    Tools: all tools found\n  TODO  Passkey: none",
    );
  });
});

describe("setup terminal helpers", () => {
  it("drops the Node the ./zuke launcher put on PATH, and keeps the owner's own", () => {
    const zukeNode = "/home/o/.zuke/node/v26.13.1/bin";
    expect(ownerPath(`${zukeNode}:/usr/local/bin:/usr/bin`, `${zukeNode}/node`, "/home/o")).toBe("/usr/local/bin:/usr/bin");
    expect(ownerPath("/opt/node/bin:/usr/bin", "/opt/node/bin/node", "/home/o")).toBe("/opt/node/bin:/usr/bin");
    // The launcher's ZUKE_NODE_HOME moves its Node elsewhere.
    expect(ownerPath("/cache/node/v26/bin:/usr/bin", "/cache/node/v26/bin/node", "/home/o", "/cache/node/")).toBe("/usr/bin");
  });

  let dir = "";
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "klyro-setup-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("finds klyro through an npm link symlink, and skips files that are not executable", async () => {
    const clone = join(dir, "clone", "dist");
    await mkdir(clone, { recursive: true });
    await writeFile(join(clone, "bin.js"), "#!/usr/bin/env node\n");
    await chmod(join(clone, "bin.js"), 0o755);
    const plain = join(dir, "plain");
    const linked = join(dir, "linked");
    await mkdir(plain);
    await mkdir(linked);
    await writeFile(join(plain, "klyro"), "not executable");
    await symlink(join(clone, "bin.js"), join(linked, "klyro"));
    expect(await findOnPath("klyro", `${plain}:${linked}`)).toBe(await import("node:fs/promises").then((fs) => fs.realpath(join(clone, "bin.js"))));
    expect(await findOnPath("klyro", plain)).toBeUndefined();
  });
});

describe("setup terminal hand-over", () => {
  function fakes() {
    const log: string[] = [];
    let sigint: (() => void) | undefined;
    let pending: { reject: (error: Error) => void } | undefined;
    let answers: string[] = [];
    const prompt = (): Prompt => {
      log.push("open");
      const closeListeners: Array<() => void> = [];
      return {
        question: (text) =>
          new Promise((resolve, reject) => {
            log.push(`ask ${text.trim()}`);
            const answer = answers.shift();
            if (answer !== undefined) resolve(answer);
            else pending = { reject };
          }),
        close: () => {
          log.push("close");
          if (pending !== undefined) {
            const error = new Error("The operation was aborted");
            error.name = "AbortError";
            pending.reject(error);
            pending = undefined;
          }
          for (const listener of closeListeners) listener();
        },
        on: (event, listener) => {
          if (event === "SIGINT") sigint = listener;
          else closeListeners.push(listener);
        },
      };
    };
    let exit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
    const spawn = (program: string): Child => {
      log.push(`spawn ${program} sigint-listeners=${process.listenerCount("SIGINT")}`);
      return {
        on: (event: string, listener: (...args: never[]) => void) => {
          if (event === "exit") exit = listener as typeof exit;
        },
      } as Child;
    };
    const terminal = new Terminal({ input: process.stdin, output: { write: () => true }, env: {}, prompt, spawn });
    return {
      terminal,
      log,
      setAnswers: (list: string[]) => {
        answers = list;
      },
      pressCtrlC: () => sigint?.(),
      childExits: (code: number | null, signal: NodeJS.Signals | null = null) => exit?.(code, signal),
    };
  }

  it("closes the prompt before a program runs, ignores Ctrl-C only while it runs, and opens a new prompt after", async () => {
    const f = fakes();
    f.setAnswers(["one", "two"]);
    expect(await f.terminal.io.ask("first")).toBe("one");
    const before = process.listenerCount("SIGINT");
    const running = f.terminal.interactive("brew", ["install", "tmux"]);
    expect(f.log).toEqual(["open", "ask first:", "close", `spawn brew sigint-listeners=${before + 1}`]);
    f.childExits(null, "SIGINT");
    expect(await running).toBe(130);
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect(await f.terminal.io.ask("second")).toBe("two");
    expect(f.log.slice(4)).toEqual(["open", "ask second:"]);
  });

  it("turns Ctrl-D at a question into a stop", async () => {
    const f = fakes();
    const asking = f.terminal.io.ask("first");
    f.terminal.close();
    await expect(asking).rejects.toBeInstanceOf(StoppedError);
  });

  it("stops at the next question after Ctrl-C between questions", async () => {
    const f = fakes();
    f.setAnswers(["one"]);
    await f.terminal.io.ask("first");
    f.pressCtrlC();
    await expect(f.terminal.io.ask("second")).rejects.toBeInstanceOf(StoppedError);
  });
});
