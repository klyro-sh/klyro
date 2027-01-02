import { type ChildProcessByStdio, spawn } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, type Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { DAY } from "../src/clock.js";
import { parseConfig } from "../src/config.js";
import { FAST_HOOKS, type FastHookDeps, runFastHook } from "../src/plugin/fast-hooks.js";
import { runStatusLine } from "../src/runtimes/claude-code/status-line.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { FakeClock, tempDir } from "./helpers.js";
import { MINIMAL_ENTRIES } from "./runtime-names.js";

/** Klyro's status line command (klyro-sh/klyro#1241): what it records of the weekly usage, and that the owner's own line stays as it is. */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);

/** Claude Code's status line JSON, shortened from its documentation, with the weekly limit `sevenDay`. */
const statusJson = (sevenDay: unknown) => ({
  hook_event_name: "Status",
  session_id: "abc123",
  cwd: "/work/app",
  model: { id: "claude-opus-5-6", display_name: "Opus" },
  cost: { total_cost_usd: 0.01234 },
  context_window: { used_percentage: 8 },
  rate_limits: { five_hour: { used_percentage: 23.5, resets_at: Math.floor((T0 + HOUR) / 1_000) }, seven_day: sevenDay },
});
const weekly = (percent: number, resetsAt: number) => JSON.stringify(statusJson({ used_percentage: percent, resets_at: resetsAt / 1_000 }));

const config = parseConfig({ runtimes: MINIMAL_ENTRIES });
const claude = resolveRuntime(config, "claude-code");
const RESET = T0 + 3 * DAY;

/** A state folder and an owner without a status line, with a clock the test moves. */
async function world() {
  const root = await tempDir();
  const stateDir = join(root, "state");
  const claudeDir = join(root, "claude");
  await mkdir(stateDir);
  await mkdir(claudeDir);
  const clock = new FakeClock(T0);
  const file = join(stateDir, "weekly-usage.json");
  return {
    stateDir,
    clock,
    file,
    text: () => readFile(file, "utf8").catch(() => undefined),
    record: async () => JSON.parse(await readFile(file, "utf8")) as unknown,
    usage: () => claude.weeklyUsage?.(stateDir, clock.now()),
    /** One status line with `input` on stdin. */
    report: (input: string) => runStatusLine({ env: { CLAUDE_CONFIG_DIR: claudeDir }, paths: { stateDir }, clock, stdin: Readable.from([Buffer.from(input)]) }),
  };
}

describe("the record of the weekly usage", () => {
  it("is written from Claude Code's JSON, for the owner alone, and read back through the runtime", async () => {
    const w = await world();
    await w.report(weekly(41.2, RESET));
    expect(await w.record()).toEqual({ version: 1, usedPercent: 41.2, resetsAt: RESET, at: T0 });
    expect((await stat(w.file)).mode & 0o777).toBe(0o600);
    expect(await w.usage()).toEqual({ usedPercent: 41.2, resetsAt: RESET, at: T0 });
  });

  const NOTHING: ReadonlyArray<readonly [string, string]> = [
    ["no JSON", "not json"],
    ["nothing", ""],
    ["no rate_limits", JSON.stringify({ session_id: "abc123" })],
    ["no seven_day", JSON.stringify(statusJson(undefined))],
    ["no percentage", JSON.stringify(statusJson({ resets_at: RESET / 1_000 }))],
    ["a negative percentage", weekly(-1, RESET)],
    ["a percentage that is a string", JSON.stringify(statusJson({ used_percentage: "41", resets_at: RESET / 1_000 }))],
    ["a percentage that is not finite", weekly(41, RESET).replace('"used_percentage":41', '"used_percentage":1e999')],
    ["no reset", JSON.stringify(statusJson({ used_percentage: 99 }))],
    ["a reset that has passed", weekly(99, T0)],
    ["a reset more than 8 days ahead", weekly(99, T0 + 8 * DAY + 1_000)],
  ];
  it.each(NOTHING)("is neither made nor changed by %s", async (_, input) => {
    const w = await world();
    await w.report(input);
    expect(await readdir(w.stateDir)).toEqual([]);
    await w.report(weekly(10, RESET));
    const before = await w.text();
    w.clock.advance(2);
    await w.report(input);
    expect(await w.text()).toBe(before);
  });

  it("takes a reset of exactly 8 days ahead", async () => {
    const w = await world();
    await w.report(weekly(1, T0 + 8 * DAY));
    expect(await w.usage()).toMatchObject({ resetsAt: T0 + 8 * DAY });
  });

  it("takes a higher percentage at once, and a lower one only after an hour without a confirmation", async () => {
    const w = await world();
    await w.report(weekly(40, RESET));
    w.clock.advance(1);
    await w.report(weekly(41, RESET));
    expect(await w.usage()).toEqual({ usedPercent: 41, resetsAt: RESET, at: T0 + 1 });
    w.clock.advance(HOUR);
    await w.report(weekly(12, RESET));
    expect(await w.usage()).toEqual({ usedPercent: 41, resetsAt: RESET, at: T0 + 1 });
    w.clock.advance(1);
    await w.report(weekly(12, RESET));
    expect(await w.usage()).toEqual({ usedPercent: 12, resetsAt: RESET, at: T0 + HOUR + 2 });
  });

  it("gives way to any percentage once its reset has passed", async () => {
    const w = await world();
    const soon = T0 + 10 * MINUTE;
    await w.report(weekly(90, soon));
    w.clock.advance(10 * MINUTE);
    await w.report(weekly(0, soon + 7 * DAY));
    expect(await w.usage()).toEqual({ usedPercent: 0, resetsAt: soon + 7 * DAY, at: soon });
  });

  it("gives way to any percentage, also the same report, when its time lies in the future", async () => {
    for (const percent of [40, 3]) {
      const w = await world();
      await writeFile(w.file, JSON.stringify({ version: 1, usedPercent: 40, resetsAt: RESET, at: T0 + MINUTE }));
      await w.report(weekly(percent, RESET));
      expect(await w.usage()).toEqual({ usedPercent: percent, resetsAt: RESET, at: T0 });
    }
  });

  it("gives way to any percentage when the file is no valid record", async () => {
    for (const text of ["{", "[]", JSON.stringify({ version: 2, usedPercent: 40, resetsAt: RESET, at: T0 }), JSON.stringify({ version: 1, usedPercent: 40, resetsAt: RESET, at: T0, extra: 1 })]) {
      const w = await world();
      await writeFile(w.file, text);
      await w.report(weekly(3, RESET));
      expect(await w.usage(), text).toEqual({ usedPercent: 3, resetsAt: RESET, at: T0 });
    }
  });

  it("is not written again by the same report for 5 minutes, unless the reset moved by more than a minute", async () => {
    const w = await world();
    await w.report(weekly(40, RESET));
    w.clock.advance(4 * MINUTE);
    await w.report(weekly(40, RESET + MINUTE));
    expect(await w.usage()).toEqual({ usedPercent: 40, resetsAt: RESET, at: T0 });
    w.clock.advance(2 * MINUTE);
    await w.report(weekly(40, RESET));
    expect(await w.usage()).toEqual({ usedPercent: 40, resetsAt: RESET, at: T0 + 6 * MINUTE });
    await w.report(weekly(40, RESET + 2 * MINUTE));
    expect(await w.usage()).toEqual({ usedPercent: 40, resetsAt: RESET + 2 * MINUTE, at: T0 + 6 * MINUTE });
  });
});

describe("weeklyUsage", () => {
  it("is undefined without a file, for no JSON, for an unknown field, and once the reset has passed", async () => {
    const w = await world();
    expect(await w.usage()).toBeUndefined();
    const record = { version: 1, usedPercent: 40, resetsAt: RESET, at: T0 };
    for (const text of ["not json", JSON.stringify({ ...record, account: "x" })]) {
      await writeFile(w.file, text);
      expect(await w.usage(), text).toBeUndefined();
    }
    await writeFile(w.file, JSON.stringify(record));
    expect(await claude.weeklyUsage?.(w.stateDir, RESET - 1)).toEqual({ usedPercent: 40, resetsAt: RESET, at: T0 });
    expect(await claude.weeklyUsage?.(w.stateDir, RESET)).toBeUndefined();
  });

  it("is no member of the kinds local-pi and opencode", () => {
    for (const kind of ["local-pi", "opencode"] as const) expect(resolveRuntime(config, kind), kind).not.toHaveProperty("weeklyUsage");
  });
});

describe("runFastHook", () => {
  const unread = async () => {
    throw new Error("stdin was read as text");
  };

  it("runs the status line itself, and does nothing for the kind codex", async () => {
    expect(FAST_HOOKS.has("status-line")).toBe(true);
    const w = await world();
    const paths = { stateDir: w.stateDir } as NonNullable<FastHookDeps["paths"]>;
    // With the variable set the command ends before it touches stdin, so this process's own is left alone.
    const deps: FastHookDeps = { env: { KLYRO_STATUS_LINE: "1" }, stdin: unread, paths, clock: w.clock, print: unread };
    expect(await runFastHook("status-line", deps)).toBe(true);
    expect(await runFastHook("status-line", { ...deps, env: {}, kind: "codex" })).toBe(true);
    expect(await readdir(w.stateDir)).toEqual([]);
  });

  it("reads no stdin for another kind", async () => {
    const w = await world();
    const stdin = Readable.from([Buffer.from(weekly(1, RESET))]);
    await runStatusLine({ env: {}, paths: { stateDir: w.stateDir }, clock: w.clock, kind: "codex", stdin });
    expect(stdin.readableDidRead).toBe(false);
    expect(await readdir(w.stateDir)).toEqual([]);
  });
});

/** Real processes: output passed through, exit codes and signals are what the operating system gives. */
describe("klyro hook status-line as a process", () => {
  const ROOT = join(import.meta.dirname, "..");
  /** The real clock runs here, so the reset lies three days after now. */
  const input = () => weekly(41, Math.floor(Date.now() / 1_000) * 1_000 + 3 * DAY);

  /** Folders for one owner, whose user settings hold `settings` as text, if any. */
  async function owner(settings?: unknown) {
    const dir = await tempDir();
    const stateDir = join(dir, "state");
    const claudeDir = join(dir, "claude");
    await mkdir(stateDir);
    await mkdir(claudeDir);
    if (settings !== undefined) await writeFile(join(claudeDir, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
    const start = (extra: Record<string, string> = {}) => {
      const child = spawn(process.execPath, ["--import", join(ROOT, "test", "ts-loader.mjs"), join(ROOT, "src", "bin.ts"), "hook", "status-line"], {
        stdio: ["pipe", "pipe", "pipe"],
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir, OUT: dir, CLAUDE_CONFIG_DIR: claudeDir, KLYRO_STATE_DIR: stateDir, KLYRO_CONFIG_DIR: join(dir, "config"), ...extra },
      });
      // A command that ends without reading its stdin closes the pipe.
      child.stdin.on("error", () => undefined);
      return { child, ended: endOf(child) };
    };
    return {
      dir,
      stateDir,
      start,
      run: (stdin: string | Buffer, extra?: Record<string, string>) => {
        const { child, ended } = start(extra);
        child.stdin.end(stdin);
        return ended;
      },
    };
  }

  type Child = ChildProcessByStdio<Writable, Readable, Readable>;

  async function endOf(child: Child) {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((done) => child.on("close", (...end) => done(end)));
    return { code, signal, stdout: Buffer.concat(stdout).toString("latin1"), stderr: Buffer.concat(stderr).toString("latin1") };
  }

  const commandOf = (command: string) => ({ env: { SECRET: "sk-owner" }, statusLine: { type: "command", command, padding: 2 } });
  const recorded = async (stateDir: string) => JSON.parse(await readFile(join(stateDir, "weekly-usage.json"), "utf8")) as unknown;

  const COLOURS = `cat > "$OUT/stdin"; pwd > "$OUT/cwd"; printf '%s' "$KLYRO_STATUS_LINE" > "$OUT/nested"; printf '\\033[32mOpus\\033[0m 41%%\\nline two \\377'; printf 'warned' >&2; exit 3`;
  const COLOURS_SEEN = { code: 3, signal: null, stdout: "\u001b[32mOpus\u001b[0m 41%\nline two \u00ff", stderr: "warned" };

  it("gives the owner's command the same bytes, and passes its output and exit code through", async () => {
    const o = await owner(commandOf(COLOURS));
    // Bytes that are no UTF-8, inside a string, and a line break at the end: decoding would change them.
    const [head = "", tail = ""] = input().split("abc123");
    const bytes = Buffer.concat([Buffer.from(`${head}abc`), Buffer.from([0xff, 0xfe]), Buffer.from(`${tail}\n`)]);
    expect(await o.run(bytes)).toEqual(COLOURS_SEEN);
    expect((await readFile(join(o.dir, "stdin"))).equals(bytes)).toBe(true);
    expect((await readFile(join(o.dir, "cwd"), "utf8")).trim().endsWith(o.dir)).toBe(true);
    expect(await readFile(join(o.dir, "nested"), "utf8")).toBe("1");
    expect(await recorded(o.stateDir)).toMatchObject({ version: 1, usedPercent: 41 });
  });

  it("shows the same when the state folder cannot be written", async () => {
    const o = await owner(commandOf(COLOURS));
    await writeFile(join(o.dir, "file"), "");
    expect(await o.run(input(), { KLYRO_STATE_DIR: join(o.dir, "file", "state") })).toEqual(COLOURS_SEEN);
  });

  it("passes through a command that ends at once and never reads its 1 MB of stdin", async () => {
    const o = await owner(commandOf("printf quick; exit 4"));
    const big = JSON.stringify({ ...(JSON.parse(input()) as object), pad: "x".repeat(1_000_000) });
    expect(await o.run(big)).toEqual({ code: 4, signal: null, stdout: "quick", stderr: "" });
  });

  it("records nothing from more than 1 MiB of stdin, and still gives all of it to the owner's command", async () => {
    const o = await owner(commandOf("wc -c | tr -d ' '"));
    const big = JSON.stringify({ ...(JSON.parse(input()) as object), pad: "x".repeat(1024 * 1024) });
    expect(await o.run(big)).toEqual({ code: 0, signal: null, stdout: `${big.length}\n`, stderr: "" });
    expect(await readdir(o.stateDir)).toEqual([]);
  });

  it.each([
    ["no user settings file", undefined],
    ["one that is no JSON", '{ "env": { "SECRET": "sk-owner" }'],
    ["no statusLine", { env: { SECRET: "sk-owner" } }],
    ["an empty command", { statusLine: { type: "command", command: "" } }],
    ["another type", { statusLine: { type: "static", command: "printf no" } }],
  ])("prints nothing, ends with 0 and records the numbers with %s", async (_, settings) => {
    const o = await owner(settings);
    expect(await o.run(input())).toEqual({ code: 0, signal: null, stdout: "", stderr: "" });
    expect(await recorded(o.stateDir)).toMatchObject({ version: 1, usedPercent: 41 });
  });

  it("reads, starts and writes nothing with KLYRO_STATUS_LINE set", async () => {
    const o = await owner(commandOf('touch "$OUT/ran"; printf no'));
    // Stdin stays open: a command that read it would not end.
    const { ended } = o.start({ KLYRO_STATUS_LINE: "1" });
    expect(await ended).toEqual({ code: 0, signal: null, stdout: "", stderr: "" });
    expect(await readdir(o.stateDir)).toEqual([]);
    expect(await readdir(o.dir)).not.toContain("ran");
  });

  /** Resolves once the owner's command said that it runs. */
  const started = (child: Child) => new Promise<void>((done) => child.stdout.once("data", () => done()));

  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)("passes %s on to the owner's command, and leaves no temporary file", async (signal) => {
    const o = await owner(commandOf("echo started; exec sleep 60"));
    const { child, ended } = o.start();
    child.stdin.end(input());
    await started(child);
    child.kill(signal);
    expect(await ended).toEqual({ code: 1, signal: null, stdout: "started\n", stderr: "" });
    expect([[], ["weekly-usage.json"]]).toContainEqual(await readdir(o.stateDir));
  });

  it("waits for a command that handles the signal, and ends with its exit code", async () => {
    const o = await owner(commandOf("trap 'echo bye; exit 7' TERM; echo started; while :; do sleep 0.05; done"));
    const { child, ended } = o.start();
    child.stdin.end(input());
    await started(child);
    child.kill("SIGTERM");
    expect(await ended).toEqual({ code: 7, signal: null, stdout: "started\nbye\n", stderr: "" });
  });

  it("starts no command after a SIGTERM while stdin is still open", async () => {
    const o = await owner(commandOf('touch "$OUT/ran"; printf no'));
    const { child, ended } = o.start();
    // More than the pipe holds: once it is all taken, the command reads, and so it listens for signals.
    await new Promise<void>((done) => child.stdin.write(`{"pad":"${"x".repeat(1_000_000)}`, () => done()));
    child.kill("SIGTERM");
    expect(await ended).toEqual({ code: 1, signal: null, stdout: "", stderr: "" });
    expect(await readdir(o.dir)).not.toContain("ran");
    expect(await readdir(o.stateDir)).toEqual([]);
  });
});
