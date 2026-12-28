import { lstat, mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ActivityLog } from "../src/activity-log.js";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import type { RunResult } from "../src/exec.js";
import { RUNTIME_SIGN_IN_OWNER_ONLY } from "../src/owner-only.js";
import type { KlyroPaths } from "../src/paths.js";
import { guardBash } from "../src/plugin/hooks.js";
import { Refusal } from "../src/refusal.js";
import { runtimeStatuses, statusLine } from "../src/runtimes/status.js";
import { recordCredentialFiles } from "../src/sessions/credential-files.js";
import { type FakeCall, FakeClock, tempDir, tempPaths } from "./helpers.js";

/** `klyro runtime list` and `klyro runtime sign-in` (klyro-sh/klyro#873). No runtime is installed: every program here is made up. */

const EMAIL = "owner@example.com";
const CODEX = { cx: { kind: "codex", command: "cx-cli" } };
const REC = { flint: { kind: "local-pi", local: { server: "rec", model: "flint" } } };
const ALL = { runtimes: { ...CODEX, ...REC } };

type Answer = Partial<RunResult> | Error;
/** What each fake program answers, by its name and its arguments; each also prints an email. */
const GOOD: Readonly<Record<string, Answer>> = {
  "claude --version": { stdout: "2.1.350 (Claude Code)", stderr: EMAIL },
  "claude auth status --json": { stdout: JSON.stringify({ loggedIn: true, email: EMAIL }), stderr: EMAIL },
  "cx-cli --version": { stdout: "codex-cli 0.180.0", stderr: EMAIL },
  "cx-cli login status": { stdout: `Logged in as ${EMAIL}`, stderr: EMAIL },
  "rec status": { stdout: JSON.stringify({ ready: true, model: "flint", endpoint: "http://127.0.0.1:11500/v1", context: 4096, account: EMAIL }), stderr: EMAIL },
};

interface Started {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>> | undefined;
}

let paths: KlyroPaths;
let clock: FakeClock;
let calls: FakeCall[];
let started: Started[];
beforeEach(async () => {
  paths = await tempPaths();
  clock = new FakeClock();
  calls = [];
  started = [];
});

interface World {
  readonly config?: unknown;
  readonly answers?: Readonly<Record<string, Answer>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly terminal?: boolean;
  /** Stands in for the sign-in program: its exit code. */
  readonly signIn?: () => Promise<number> | number;
}

/** Runs `klyro runtime …` and gives what it printed, its exit and its refusal. */
async function klyro(argv: readonly string[], { config = ALL, answers = {}, env = {}, terminal = true, signIn = () => 0 }: World = {}) {
  await mkdir(dirname(paths.configFile), { recursive: true });
  await writeFile(paths.configFile, typeof config === "string" ? config : JSON.stringify(config));
  const all: Readonly<Record<string, Answer>> = { ...GOOD, ...answers };
  let out = "";
  let failed = false;
  const program = buildProgram({
    env,
    paths,
    clock,
    run: async (name, args) => {
      calls.push({ program: name, args: [...args] });
      const answer = all[[name, ...args].join(" ")] ?? { code: 127, stderr: `${name}: not found` };
      if (answer instanceof Error) throw answer;
      return { code: answer.code ?? 0, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
    },
    out: (text) => void (out += text),
    err: (text) => void (out += text),
    fail: () => void (failed = true),
    interactive: async (line, extra) => {
      started.push({ argv: line, env: extra });
      return signIn();
    },
    isTerminal: () => terminal,
    atTerminal: () => terminal,
  });
  program.exitOverride();
  const error = await program.parseAsync(["node", "klyro", "runtime", ...argv]).then(() => undefined, (e: unknown) => e as Error);
  return { out, lines: out.trimEnd().split("\n"), failed: failed || error !== undefined, error };
}

const list = async (world: World = {}, ...options: string[]) => klyro(["list", ...options], world);
const rowOf = (lines: readonly string[], id: string) => lines.find((line) => line.startsWith(`${id} (`)) ?? expect.fail(`no row for ${id}`);
const cacheFile = () => join(paths.cacheDir, "runtime-probe.json");
const kept = async (): Promise<Record<string, { at: number }>> => JSON.parse(await readFile(cacheFile(), "utf8"));
const codexHome = async () => join(await realpath(paths.stateDir), "codex-home");
const nothingMade = async () => expect(await readdir(paths.stateDir).catch(() => [])).not.toContain("codex-home");

describe("klyro runtime list", () => {
  it("prints one line per configured runtime, in the config's order, also for one nothing uses", async () => {
    const { lines, failed } = await list();
    expect(lines.map((line) => line.split(" ")[0])).toEqual(["claude-code", "cx", "flint"]);
    expect(failed).toBe(false);
    expect(lines[0]).toBe("claude-code (Claude Code, claude-code)  ok  program claude  version 2.1.350  used  sign-in: signed in  Claude Code 2.1.350, signed in");
    expect(lines[1]).toBe(
      "cx (Codex CLI, codex)  ok  program cx-cli  version 0.180.0  not used  sign-in: signed in  sessions' sign-in: not needed: no Klyro session runs on it  nothing uses it; Codex CLI 0.180.0, signed in",
    );
    expect(lines[2]).toMatch(/^flint \(Local Pi, local-pi\) {2}ok .* sign-in: none {2}only `klyro local-ask` uses it; .*Rec serves flint/);
  });

  it.each<[string, Record<string, Answer>, string, string]>([
    ["missing", { "claude --version": { code: 127 } }, "sign-in: could not tell", "claude not found or not working (Claude Code); install Claude Code"],
    ["signed-out", { "claude auth status --json": { stdout: '{"loggedIn":false}' } }, "sign-in: not signed in", "2.1.350 is not signed in"],
    ["too-old", { "claude --version": { stdout: "2.1.200" } }, "sign-in: signed in", "is too old: Klyro needs 2.1.314 or newer"],
    ["version-unknown", { "claude --version": { stdout: "Claude Code" } }, "version unknown", "could not read its version"],
    ["cannot-say", { "claude auth status --json": { code: 1 } }, "sign-in: could not tell", "could not tell whether it is signed in"],
    ["failed", { "claude --version": new Error(`spawn failed for ${EMAIL}`) }, "sign-in: could not tell", "Klyro could not check it"],
  ])("says %s, exits 0 and still prints the other lines", async (state, answers, part, sentence) => {
    const { lines, failed } = await list({ answers });
    expect(failed).toBe(false);
    expect(lines).toHaveLength(3);
    const row = rowOf(lines, "claude-code");
    for (const text of [`  ${state}  `, part, sentence]) expect(row).toContain(text);
    expect(rowOf(lines, "cx")).toContain("  ok  ");
  });

  it("keeps a missing program's install hint out of the row's sentence, and prints it once after it", async () => {
    const run = async () => ({ code: 127, stdout: "", stderr: "" });
    const [row = expect.fail("no row")] = await runtimeStatuses({ paths, run, now: clock.now() }, parseConfig(ALL), { ids: ["cx"] });
    const HINT = "Install Codex CLI from https://developers.openai.com/codex/cli/";
    expect(row).toMatchObject({ state: "missing", installHint: HINT, sentence: "nothing uses it; cx-cli not found or not working (Codex CLI)" });
    const line = statusLine(row);
    expect(line.endsWith(`  ${row.sentence}; ${HINT}`)).toBe(true);
    expect(line.split(HINT)).toHaveLength(2);
  });

  it("says why a local server does not answer", async () => {
    const { lines } = await list({ answers: { "rec status": { code: 3, stdout: EMAIL } } });
    expect(rowOf(lines, "flint")).toMatch(/ {2}not-ready .*`rec status` exited 3; start Flint in Rec$/);
  });

  it("says that a role's runtime is refused, whatever the verdict", async () => {
    const config = { ...ALL, sessions: { triage: { runtime: "cx" } } };
    const REFUSED = "triage cannot run on runtime cx: Codex CLI runs only worker sessions in Klyro";
    const ok = rowOf((await list({ config })).lines, "cx");
    expect(ok).toContain("  unusable  ");
    expect(ok).toContain(REFUSED);
    const missing = rowOf((await list({ config, answers: { "cx-cli --version": { code: 127 } } }, "--check")).lines, "cx");
    expect(missing).toContain("  missing  ");
    expect(missing).toContain(REFUSED);
  });

  it("uses a kept ok probe as doctor does, and asks again with --check", async () => {
    const probes = () => calls.filter((call) => call.program === "claude" && call.args[0] === "--version").length;
    await list();
    const first = (await kept())["claude-code"]?.at;
    clock.advance(60_000);
    await list();
    expect(probes()).toBe(1);
    expect((await kept())["claude-code"]?.at).toBe(first);
    await list({}, "--check");
    expect(probes()).toBe(2);
    expect((await kept())["claude-code"]?.at).toBe(clock.now());
    await list({ answers: { "claude --version": new Error("gone") } }, "--check");
    expect(Object.keys(await kept())).toEqual(["cx"]);
  });

  describe("with a worker on Codex, the preview allowed", () => {
    const config = { ...ALL, sessions: { worker: { runtime: "cx", allowPreviewRuntime: true } } };
    const signSessionsIn = async () => {
      await mkdir(join(paths.stateDir, "codex-home"), { recursive: true });
      await writeFile(join(paths.stateDir, "codex-home", "auth.json"), "made up");
    };

    it("is unusable while its sessions are signed out, and ok once they are signed in, whatever the owner's own sign-in", async () => {
      const answers = { "cx-cli login status": { stdout: "Not logged in" } };
      const out = rowOf((await list({ config, answers })).lines, "cx");
      for (const text of ["  unusable  ", "  used  ", "  sign-in: not signed in  ", "sessions' sign-in: not signed in", "Klyro's Codex CLI sessions are not signed in"]) expect(out).toContain(text);
      await signSessionsIn();
      const signedIn = rowOf((await list({ config, answers })).lines, "cx");
      for (const text of ["  ok  ", "  sign-in: not signed in  ", "sessions' sign-in: signed in"]) expect(signedIn).toContain(text);
    });

    it("is unusable while the preview is not allowed, and says which switch allows it", async () => {
      await signSessionsIn();
      const row = rowOf((await list({ config: { ...ALL, sessions: { worker: { runtime: "cx" } } } })).lines, "cx");
      expect(row).toContain("  unusable  ");
      expect(row).toContain("worker cannot run on runtime cx: it is a preview (no real Codex has run a worker or Klyro's hooks); sessions.worker.allowPreviewRuntime lets it run");
    });

    it("is unusable when it cannot tell whether they are signed in", async () => {
      await mkdir(join(paths.stateDir, "codex-home", "auth.json"), { recursive: true });
      const row = rowOf((await list({ config })).lines, "cx");
      expect(row).toContain("  unusable  ");
      expect(row).toContain("sessions are signed in (not a file)");
    });

    it("is unusable with a version too old for sessions", async () => {
      await signSessionsIn();
      const row = rowOf((await list({ config, answers: { "cx-cli --version": { stdout: "codex-cli 0.150.0" } } })).lines, "cx");
      expect(row).toContain("  unusable  ");
      expect(row).toContain("Codex CLI 0.150.0 is too old for sessions: Klyro needs 0.180.0 or newer");
    });
  });
});

describe("klyro runtime sign-in", () => {
  it("starts exactly the configured command with the runtime's own arguments, and prints the row", async () => {
    const { lines, failed } = await klyro(["sign-in", "claude-code"]);
    expect(started).toEqual([{ argv: ["claude", "auth", "login"], env: {} }]);
    expect(lines[0]).toBe("This signs you in to Claude Code.");
    expect(lines[1]).toBe("Running: claude auth login");
    expect(lines[2]).toMatch(/^claude-code \(.* {2}ok {2}/);
    expect(failed).toBe(false);
  });

  it("starts a command with a space and a quote in its path as one program", async () => {
    const odd = "/opt/my tools/o'claude";
    const config = { runtimes: { "claude-code": { kind: "claude-code", command: odd } } };
    await klyro(["sign-in", "claude-code"], { config, answers: { [`${odd} --version`]: { stdout: "2.1.350" }, [`${odd} auth status --json`]: { stdout: '{"loggedIn":true}' } } });
    expect(started[0]?.argv).toEqual([odd, "auth", "login"]);
  });

  it("sets no CODEX_HOME for the owner's own Codex sign-in, and makes no folder", async () => {
    const { failed } = await klyro(["sign-in", "cx"]);
    expect(started).toEqual([{ argv: ["cx-cli", "login"], env: {} }]);
    expect(failed).toBe(false);
    await nothingMade();
  });

  it("signs Klyro's own sessions in in their folder, made for the owner alone", async () => {
    let mode = 0;
    const signIn = async () => {
      const home = await codexHome();
      mode = (await lstat(home)).mode & 0o777;
      await writeFile(join(home, "auth.json"), "made up");
      return 0;
    };
    const { failed, lines } = await klyro(["sign-in", "cx", "--sessions"], { signIn });
    expect(started).toEqual([{ argv: ["cx-cli", "login"], env: { CODEX_HOME: await codexHome() } }]);
    expect(mode).toBe(0o700);
    expect(lines[1]).toBe(`Running: CODEX_HOME=${await codexHome()} cx-cli login`);
    expect(failed).toBe(false);
  });

  it("exits 1 when the sessions' program exits 0 and no sign-in is there, though the owner's own is", async () => {
    const { failed, out } = await klyro(["sign-in", "cx", "--sessions"]);
    expect(failed).toBe(true);
    expect(out).toContain("ended with code 0, and Klyro finds no sign-in.");
  });

  it("exits 1 with the program's code, though already signed in, and prints the row", async () => {
    const { failed, lines, error } = await klyro(["sign-in", "claude-code"], { signIn: () => 1 });
    expect(error).toBeUndefined();
    expect(failed).toBe(true);
    expect(lines[2]).toBe("The sign-in program ended with code 1; a sign-in is there.");
    expect(lines[3]).toMatch(/^claude-code \(/);
  });

  it("exits 1 when the program exits 0 and no sign-in is there", async () => {
    const { failed, out } = await klyro(["sign-in", "claude-code"], { answers: { "claude auth status --json": { stdout: '{"loggedIn":false}' } } });
    expect(failed).toBe(true);
    expect(out).toContain("ended with code 0, and Klyro finds no sign-in.");
  });

  it("probes again though an ok probe is kept: it stores the new one, and removes one that is no longer ok", async () => {
    await list();
    const before = await kept();
    clock.advance(60_000);
    await klyro(["sign-in", "claude-code"]);
    expect(await kept()).toMatchObject({ "claude-code": { at: clock.now() }, cx: { at: before.cx?.at } });
    await klyro(["sign-in", "claude-code"], { answers: { "claude auth status --json": { stdout: '{"loggedIn":false}' } } });
    expect(Object.keys(await kept())).toEqual(["cx"]);
  });

  describe("with the owner's CODEX_HOME", () => {
    it("names that folder, and klyro install while Klyro does not know it", async () => {
      const folder = await tempDir();
      const env = { CODEX_HOME: folder };
      const { lines, failed } = await klyro(["sign-in", "cx"], { env });
      expect(lines[0]).toContain(`the sign-in is made in ${folder}. Klyro's helpers use ~/.codex whatever it says.`);
      expect(lines[0]).toContain("run `klyro install` in this shell");
      expect(started).toEqual([{ argv: ["cx-cli", "login"], env: {} }]);
      expect(failed).toBe(false);
      await recordCredentialFiles(paths.stateDir, env);
      const known = await klyro(["sign-in", "cx"], { env });
      expect(known.lines[0]).toContain(folder);
      expect(known.lines[0]).not.toContain("klyro install");
    });

    it.each<[string, () => Promise<string>, string]>([
      ["Klyro's codex-home", async () => join(paths.stateDir, "codex-home"), "Klyro's own Codex sessions"],
      ["a link to it", async () => {
        const home = join(paths.stateDir, "codex-home");
        await mkdir(home, { recursive: true });
        const link = join(await tempDir(), "link");
        await symlink(home, link);
        return link;
      }, "Klyro's own Codex sessions"],
      ["a link to it before it is there", async () => {
        await mkdir(paths.stateDir, { recursive: true });
        const link = join(await tempDir(), "link");
        await symlink(paths.stateDir, link);
        return join(link, "codex-home");
      }, "Klyro's own Codex sessions"],
      ["a link to it, itself not there yet", async () => {
        await mkdir(paths.stateDir, { recursive: true });
        const link = join(await tempDir(), "link");
        await symlink(join(paths.stateDir, "codex-home"), link);
        return link;
      }, "could not tell where CODEX_HOME leads"],
      ["a path through a link to a state folder that is not there yet", async () => {
        const link = join(await tempDir(), "link");
        await symlink(paths.stateDir, link);
        return join(link, "codex-home");
      }, "could not tell where CODEX_HOME leads"],
      ["a relative path", async () => "codex", "CODEX_HOME is a relative path"],
      ["a pattern", async () => "/x/*", "deny rules read as a pattern"],
      ["a link that leads to itself", async () => {
        const link = join(await tempDir(), "loop");
        await symlink(link, link);
        return link;
      }, "could not tell where CODEX_HOME leads"],
    ])("refuses %s and starts nothing", async (_name, make, text) => {
      const { error } = await klyro(["sign-in", "cx"], { env: { CODEX_HOME: await make() } });
      expect(error).toBeInstanceOf(Refusal);
      expect(error?.message).toContain(text);
      expect(started).toEqual([]);
      expect(calls).toEqual([]);
    });
  });

  it.each<[string, string[], string]>([
    ["an unknown id", ["nope"], '"nope" is not a configured runtime; configured: claude-code, cx, flint'],
    ["constructor", ["constructor"], '"constructor" is not a configured runtime'],
    ["a runtime with no sign-in", ["flint"], "Local Pi (flint) has no sign-in"],
    ["--sessions for a runtime without one", ["claude-code", "--sessions"], "has no separate sign-in for Klyro's sessions"],
  ])("refuses %s before any program runs", async (_name, args, text) => {
    const { error, failed } = await klyro(["sign-in", ...args]);
    expect(error).toBeInstanceOf(Refusal);
    expect(error?.message).toContain(text);
    expect(failed).toBe(true);
    expect(started).toEqual([]);
    expect(calls).toEqual([]);
    await nothingMade();
  });

  it("refuses a sessions' sign-in file that is a link, with what is there", async () => {
    const home = join(paths.stateDir, "codex-home");
    await mkdir(home, { recursive: true });
    await writeFile(join(paths.stateDir, "own.json"), "made up");
    await symlink(join(paths.stateDir, "own.json"), join(home, "auth.json"));
    const { error } = await klyro(["sign-in", "cx", "--sessions"]);
    expect(error).toBeInstanceOf(Refusal);
    expect(error?.message).toContain("(not a file)");
    expect(error?.message).toContain(await codexHome());
    expect(started).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("refuses a missing program with its install hint, though an ok probe is kept, and makes no folder", async () => {
    await list();
    calls = [];
    const { error } = await klyro(["sign-in", "cx", "--sessions"], { answers: { "cx-cli --version": { code: 127 } } });
    expect(error).toBeInstanceOf(Refusal);
    expect(error?.message).toBe("cx-cli not found or not working (Codex CLI); Install Codex CLI from https://developers.openai.com/codex/cli/");
    expect(calls).toEqual([{ program: "cx-cli", args: ["--version"] }]);
    expect(started).toEqual([]);
    await nothingMade();
  });

  it("refuses when the probe throws, without its text", async () => {
    const { error } = await klyro(["sign-in", "cx"], { answers: { "cx-cli --version": new Error(EMAIL) } });
    expect(error).toBeInstanceOf(Refusal);
    expect(error?.message).toBe("Klyro could not check it");
    expect(started).toEqual([]);
  });

  it.each<[string, World]>([
    ["KLYRO_ROLE", { env: { KLYRO_ROLE: "manager" } }],
    ["an empty KLYRO_ROLE", { env: { KLYRO_ROLE: "" } }],
    ["KLYRO_SESSION", { env: { KLYRO_SESSION: "klyro-x" } }],
    ["an empty KLYRO_SESSION", { env: { KLYRO_SESSION: "" } }],
    ["no terminal", { terminal: false }],
  ])("is refused with %s, before the config is read", async (_name, world) => {
    // A config that does not parse fails any command that reads it.
    const { error } = await klyro(["sign-in", "claude-code"], { ...world, config: "{ not json" });
    expect(error).toBeInstanceOf(Refusal);
    expect(error?.message).toBe(RUNTIME_SIGN_IN_OWNER_ONLY);
    expect(started).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("what the programs print", () => {
  /** Every file below a folder, as one text. */
  const allText = async (folder: string): Promise<string> => {
    const entries = await readdir(folder, { withFileTypes: true, recursive: true });
    return (await Promise.all(entries.filter((e) => e.isFile()).map((e) => readFile(join(e.parentPath, e.name), "utf8")))).join("\n");
  };

  it("reaches no output, log or cache file", async () => {
    const throws = { answers: { "cx-cli --version": new Error(EMAIL) } };
    const runs = [
      await list(),
      await list(throws, "--check"),
      await klyro(["sign-in", "claude-code"]),
      await klyro(["sign-in", "cx"]),
      await klyro(["sign-in", "cx"], throws),
      await klyro(["sign-in", "cx"], { signIn: () => 1 }),
    ];
    for (const { out, error } of runs) expect(`${out}${error?.message ?? ""}`).not.toContain(EMAIL);
    const files = await allText(paths.stateDir);
    expect(files).toContain("2.1.350");
    expect(files).not.toContain(EMAIL);
  });

  it("the activity log names a sign-in's runtime, and holds no line for the list", async () => {
    await list();
    await klyro(["sign-in", "cx"]);
    const lines = await new ActivityLog({ stateDir: paths.stateDir, clock }).read(10);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ action: "runtime sign-in", subject: "cx", ok: true });
  });
});

describe("the guard", () => {
  it.each(["worker", "manager", "triage"] as const)("refuses the sign-in in every form for a %s, and allows the list", (role) => {
    for (const form of [
      "klyro runtime sign-in cx",
      "klyro runtime sign-in cx --sessions",
      "npx klyro runtime sign-in cx",
      "/usr/local/bin/klyro runtime sign-in cx",
      "timeout 5 klyro runtime sign-in cx",
      "env -u KLYRO_ROLE -u KLYRO_SESSION klyro runtime sign-in cx",
      "sh -c 'klyro runtime sign-in cx'",
    ]) {
      expect(guardBash(form, role), form).toContain(RUNTIME_SIGN_IN_OWNER_ONLY);
    }
    for (const form of ["klyro runtime list", "klyro runtime list --check"]) expect(guardBash(form, role), form).toBeUndefined();
  });
});

it("src/runtimes/sign-in.ts names no runtime kind outside its comments", async () => {
  const text = await readFile(join(import.meta.dirname, "..", "src", "runtimes", "sign-in.ts"), "utf8");
  const code = text.split("\n").filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line)).join("\n");
  expect(code).toContain("signInPlan");
  expect(code).not.toMatch(/claude|codex|local-?pi/i);
});

it("starts no program to sign in on a local model, and says that it needs no sign-in", async () => {
  const localModel = { baseUrl: "http://127.0.0.1:11434/v1", model: "tiny", contextTokens: 65_536 };
  for (const options of [[], ["--sessions"]]) {
    const { error } = await klyro(["sign-in", "own", ...options], { config: { runtimes: { own: { kind: "codex", localModel } } } });
    expect(error?.message).toBe("Codex CLI (own) needs no sign-in: it runs a model on this machine");
  }
  expect([calls, started]).toEqual([[], []]);
});
