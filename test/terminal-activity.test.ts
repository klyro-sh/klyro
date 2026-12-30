import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { ActivityLog, activityLogFile } from "../src/activity-log.js";
import { buildProgram, defaultDeps, type ProgramDeps } from "../src/cli.js";
import { Refusal } from "../src/refusal.js";
import { atTerminal, RECORDED_COMMANDS, terminalLine, UNRECORDED_COMMANDS, UNRECORDED_GROUPS } from "../src/terminal-activity.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

/** Stands in every free text argument and option value: none of it may reach a line. */
const M = "MARKER-do-not-log";
const URL_OF = (n: number) => `https://github.com/O/r/issues/${n}?token=${M}#${M}`;
const OWNER = { client: "cli", device: null };

/** Track o/r#1 with ticket o/r#2, and one program per command, as the owner's terminal runs them. */
async function world(change: Partial<ProgramDeps> = {}) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ janitor: { enabled: false } }));
  const gh = new FakeGitHub();
  gh.addIssue("o/r#1", { title: "Track", labels: ["klyro:track"], subIssues: ["o/r#2"] });
  gh.addIssue("o/r#2", { title: "Two", labels: ["klyro:review"] });
  const clock = new FakeClock();
  const seen = { out: "", err: "", failed: 0 };
  const deps: ProgramDeps = {
    env: { GITHUB_TOKEN: "t" },
    paths,
    run: fakeRunner((name) => (name === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run,
    out: (text) => void (seen.out += text),
    err: (text) => void (seen.err += text),
    fail: () => void (seen.failed += 1),
    interactive: async () => 0,
    github: { fetch: gh.fetch, throttle: false },
    clock,
    stdin: async () => JSON.stringify(sampleDecision({ id: "d1" })),
    atTerminal: () => true,
    ...change,
  };
  /** Runs one command; `action` stands in for the command's own. */
  const klyro = async (argv: readonly string[], own: Partial<ProgramDeps> = {}, action?: () => unknown): Promise<void> => {
    const program = buildProgram({ ...deps, ...own });
    commandOf(program, argv).exitOverride();
    if (action !== undefined) commandOf(program, argv).action(async () => void (await action()));
    await program.parseAsync(["node", "klyro", ...argv]);
  };
  /** The same with no terminal, so that setting up leaves no line. */
  const quietly = (...argv: string[]) => klyro(argv, { atTerminal: () => false });
  const lines = async () => (await new ActivityLog({ stateDir: paths.stateDir, clock }).read(100)).reverse();
  const raw = () => readFile(activityLogFile(paths.stateDir), "utf8");
  return { paths, clock, seen, klyro, quietly, lines, raw };
}

/** The command the words lead to. */
function commandOf(program: Command, argv: readonly string[]): Command {
  let command = program;
  for (const word of argv) {
    const next = command.commands.find((c) => c.name() === word);
    if (next === undefined) break;
    command = next;
  }
  return command;
}

/** Every command below `command`, by its names from the top; `own` is whether it is one of `acting`, the commands given an action. */
function walk(command: Command, acting: ReadonlySet<unknown>, above: readonly string[] = []): Array<{ readonly name: string; readonly own: boolean }> {
  return command.commands.flatMap((c) => {
    const names = [...above, c.name()];
    return [{ name: names.join(" "), own: acting.has(c) }, ...walk(c, acting, names)];
  });
}

interface Sample {
  readonly argv: readonly string[];
  readonly subject?: string;
  /** What is left of it on a failed command's line. */
  readonly failed?: string;
}

const onTicket = (name: string, ...rest: string[]): Sample => ({ argv: [...name.split(" "), URL_OF(2), ...rest], subject: "O/r#2", failed: "O/r#2" });
const onId = (name: string, id: string, ...rest: string[]): Sample => ({ argv: [...name.split(" "), id, ...rest], subject: id });
const bare = (name: string, ...rest: string[]): Sample => ({ argv: [...name.split(" "), ...rest] });

const SAMPLES: readonly Sample[] = [
  onTicket("track add"),
  onTicket("track remove"),
  onTicket("track name", M),
  { argv: ["track", "set", URL_OF(1), "autoMerge", M], subject: "O/r#1 autoMerge", failed: "O/r#1" },
  onTicket("ticket add", "--title", M, "--body-file", M, "--repo", M),
  bare("ticket issue", "--title", M, "--body-file", M),
  onTicket("ticket close", "--body-file", M),
  { argv: ["ticket", "block", URL_OF(2), "--by", URL_OF(3)], subject: "O/r#2 O/r#3", failed: "O/r#2 O/r#3" },
  onTicket("ticket priority", M),
  onTicket("ticket status", M),
  onTicket("ticket approve-merge"),
  onTicket("brief write", "--file", M, "--note", M, "--ready", "--reviewed", M),
  { argv: ["ticket", "status", "linear:acme:o/r:app-12", M], subject: "linear:acme:o/r:APP-12", failed: "linear:acme:o/r:APP-12" },
  { argv: ["session", "start", "worker", URL_OF(2), "--prompt", M, "--track", URL_OF(1)], subject: "worker O/r#2", failed: "worker O/r#2" },
  onId("session stop", "klyro-worker-x", "--force"),
  onTicket("session stop"),
  onId("session send", "klyro-worker-x", M, M),
  onTicket("session send", M),
  onId("session choose", "klyro-worker-x", M),
  onTicket("session choose", M),
  bare("session restore", "--json"),
  onId("decision answer", "d1", M, "--note", M),
  onId("decision acted", "d1", M),
  onId("decision ask-again", "d1", "--reason", M),
  onTicket("decision ask-finding", M, "--reason", M),
  onId("decision withdraw", "d1", "--reason", M),
  bare("decision post", "--file", M),
  onId("config set", "gates.autoMerge", M),
  { argv: ["role", "set", "worker", "model", M], subject: "worker model" },
  onId("role prompt", "worker", "--file", M),
  onId("runtime sign-in", "claude-code", "--sessions"),
  { argv: ["finding", "add", "O/r", M, "--priority", M, "--where", M], subject: "o/r", failed: "o/r" },
  onId("finding dismiss", "N-abc123", "--reason", M),
  { argv: ["finding", "dismiss", "N-abc123", "N-abc124", "N-abc123", "--reason", M], subject: "N-abc123 N-abc124" },
  { argv: ["finding", "promote", "N-abc123", "--track", URL_OF(1)], subject: "N-abc123 O/r#1", failed: "O/r#1" },
  { argv: ["finding", "promote", "N-abc123", "N-abc124", "N-abc123", "--track", URL_OF(1)], subject: "N-abc123 N-abc124 O/r#1", failed: "O/r#1" },
  { argv: ["finding", "take", URL_OF(2), "N-abc123", "N-abc124"], subject: "O/r#2 N-abc123 N-abc124", failed: "O/r#2" },
  onId("finding release", "N-abc123"),
  { argv: ["remember", "O/r", M], subject: "o/r", failed: "o/r" },
  { argv: ["forget", "O/r", "M-abc123", "--reason", M], subject: "o/r M-abc123", failed: "o/r" },
  { argv: ["overlaps", "accept", URL_OF(2), URL_OF(3), "--reason", M], subject: "O/r#2 O/r#3", failed: "O/r#2 O/r#3" },
  bare("linear key set"),
  bare("linear key remove", "--yes"),
  bare("linear connect", M, M, "--yes"),
  bare("linear disconnect", "--yes"),
  bare("push setup apple", M, "--key-id", M, "--team-id", M, "--environment", M, "--topic", M),
  bare("push setup google", M),
  bare("push remove apple", "--environment", M),
  bare("push remove google"),
  bare("push test"),
  { argv: ["repo-trust", "ask", "O/r", "--track", URL_OF(1)], subject: "o/r", failed: "o/r" },
  { argv: ["repo-trust", "revoke", "O/r"], subject: "o/r", failed: "o/r" },
  bare("friction add", "--what", M, "--workaround", M, "--cause", M, "--status", M, "--detail", M),
  onId("friction handle", "F-abc123", "--outcome", M, "--detail", M),
  onTicket("events ack", M),
  { argv: ["check", "report", "--kind", M, "--file", M, "--dir", M, "--ticket", URL_OF(2)], subject: "O/r#2", failed: "O/r#2" },
  bare("check report", "--kind", M, "--file", M),
  { argv: ["check", "report", "--kind", M, "--file", M, "--change", "https://github.com/O/r/pull/2"], subject: "O/r#2", failed: "O/r#2" },
  { argv: ["check", "report", "--kind", M, "--file", M, "--change", "O/r#2"], subject: "O/r#2", failed: "O/r#2" },
  bare("away on"),
  bare("away off"),
  bare("remote setup", "--https-port", M),
  bare("remote off"),
  bare("remote enroll"),
  { argv: ["remote", "keys", "remove", `abcd_-gh${M}`], subject: "abcd_-gh" },
  bare("passkey remove"),
  onId("secret set", "openai"),
  onId("secret rm", "openai"),
  bare("secret rotate-key"),
  onId("secret misuse settle", "klyro-worker-o-r-2-0a1b2c"),
  onId("draft return", "dr-0a1b2c3d", "--reason", M),
  { argv: ["draft", "publish", "dr-0a1b2c3d", "--parent-repo", M, "--yes"], subject: "dr-0a1b2c3d", failed: "dr-0a1b2c3d" },
  { argv: ["draft", "publish", M] },
  { argv: ["draft", "settle", "dr-0a1b2c3d", "2"], subject: "dr-0a1b2c3d 2", failed: "dr-0a1b2c3d" },
  { argv: ["draft", "settle", M, "2"] },
  onId("env create", "prod"),
  onId("env rm", "prod"),
  { argv: ["env", "rm", "prod", "openai"], subject: "prod openai" },
  { argv: ["env", "rm", "prod", "--command", "report"], subject: "prod command report" },
  { argv: ["env", "rm", "prod", "--command", M] },
  onTicket("env bind", "--none"),
  onTicket("env unbind"),
  { argv: ["env", "unbind", "O/r"], subject: "o/r", failed: "o/r" },
  bare("identity code"),
  bare("identity reset"),
  onId("identity clients revoke", "client-1"),
  { argv: ["runner", "--json", "--ticket", URL_OF(2)], subject: "O/r#2", failed: "O/r#2" },
  bare("runner"),
  bare("clerk", "--json"),
  bare("janitor run", "--json"),
  bare("update", "--force"),
  bare("triage", "--if-due"),
  { argv: ["triage", "follow", "https://github.com/O/r/pull/2"], subject: "O/r#2", failed: "O/r#2" },
  { argv: ["triage", "follow", "O/r#2"], subject: "O/r#2", failed: "O/r#2" },
  bare("daily"),
  bare("install"),
  bare("uninstall"),
];

describe("the lists", () => {
  it("hold every command with an action of its own exactly once, and nothing else", async () => {
    const { paths } = await world();
    const action = vi.spyOn(Command.prototype, "action");
    const program = buildProgram({ env: {}, paths, run: fakeRunner(() => undefined).run, out: () => {}, fail: () => {}, interactive: async () => 0 });
    const acting = new Set<unknown>(action.mock.contexts);
    action.mockRestore();
    const all = walk(program, acting);
    const names = new Set(all.map((c) => c.name));
    const listed = [...Object.keys(RECORDED_COMMANDS), ...UNRECORDED_COMMANDS];
    for (const { name } of all.filter((c) => c.own)) {
      const times = listed.filter((l) => l === name).length + UNRECORDED_GROUPS.filter((group) => name.startsWith(`${group} `)).length;
      expect(times, name).toBe(1);
    }
    const own = new Set(all.filter((c) => c.own).map((c) => c.name));
    expect(listed.filter((name) => !own.has(name))).toEqual([]);
    expect(UNRECORDED_GROUPS.filter((name) => !names.has(name))).toEqual([]);
    expect(own.size).toBeGreaterThan(100);
  });
});

describe("a line's subject", () => {
  it("has a sample for every recorded command", () => {
    const sampled = Object.keys(RECORDED_COMMANDS).filter((name) => SAMPLES.some(({ argv }) => argv.slice(0, name.split(" ").length).join(" ") === name));
    expect(sampled).toEqual(Object.keys(RECORDED_COMMANDS));
  });

  it("names what each command was done to, and holds no text that was typed", async () => {
    const { klyro, lines, raw } = await world();
    for (const { argv } of SAMPLES) await klyro(argv, {}, () => {});
    const written = await lines();
    expect(written).toHaveLength(SAMPLES.length);
    for (const [i, { argv, subject }] of SAMPLES.entries()) {
      expect(written[i]?.subject, argv.join(" ")).toBe(subject);
      expect(written[i], argv.join(" ")).toMatchObject({ actor: OWNER, signed: false, ok: true });
      expect(argv.join(" ").startsWith(written[i]?.action ?? "none"), argv.join(" ")).toBe(true);
    }
    expect(await raw()).not.toContain("MARKER");
  });

  it("holds only a track, a ticket, a repo or a role before one after a failure", async () => {
    const { klyro, lines, raw } = await world();
    for (const { argv } of SAMPLES) {
      await expect(
        klyro(argv, {}, () => {
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
    }
    const written = await lines();
    expect(written).toHaveLength(SAMPLES.length);
    for (const [i, { argv, failed }] of SAMPLES.entries()) {
      expect(written[i]?.subject, argv.join(" ")).toBe(failed);
      expect(written[i]?.ok, argv.join(" ")).toBe(false);
    }
    expect(await raw()).not.toContain("MARKER");
  });

  it("leaves out a word typed in the place of an id, a role or a ref once the command failed", () => {
    const failed = (action: string, args: string[], options = {}) => terminalLine({ action, args, options }, false);
    expect(failed("decision answer", [M, "x"])).toEqual({ action: "decision answer", ok: false });
    expect(failed("session send", [M, "x"])).toEqual({ action: "session send", ok: false });
    expect(failed("role set", ["worker", M, "x"])).toEqual({ action: "role set", ok: false });
    expect(failed("session start", [M, "o/r#2"])).toEqual({ action: "session start", subject: "o/r#2", ok: false });
    expect(failed("session start", ["worker", M])).toEqual({ action: "session start", ok: false });
    expect(failed("ticket status", [M, "ready"])).toEqual({ action: "ticket status", ok: false });
  });

  it("is left out when an argument is not plain", () => {
    const calls: ReadonlyArray<readonly [string, (bad: string) => Array<string | string[]>]> = [
      ["track set", (bad) => ["o/r#1", bad, "true"]],
      ["session stop", (bad) => [bad]],
      ["session send", (bad) => [bad, "x"]],
      ["session choose", (bad) => [bad, "1"]],
      ["decision answer", (bad) => [bad, "x"]],
      ["decision acted", (bad) => [bad, "x"]],
      ["decision ask-again", (bad) => [bad]],
      ["decision withdraw", (bad) => [bad]],
      ["config set", (bad) => [bad, "x"]],
      ["role set", (bad) => ["worker", bad, "x"]],
      ["role set", (bad) => [bad, "model", "x"]],
      ["role prompt", (bad) => [bad]],
      ["finding dismiss", (bad) => [bad]],
      ["finding promote", (bad) => [bad]],
      ["finding take", (bad) => ["o/r#2", ["fine", bad]]],
      ["finding release", (bad) => [bad]],
      ["forget", (bad) => ["o/r", bad]],
      ["friction handle", (bad) => [bad]],
      ["remote keys remove", (bad) => [bad]],
      ["identity clients revoke", (bad) => [bad]],
    ];
    for (const [action, args] of calls) {
      const options = { track: "o/r#1" };
      expect(terminalLine({ action, args: args("fine"), options }, true)?.subject, action).toContain("fine");
      for (const bad of ["two words", "a/b", "é", "line\nbreak", "", "x".repeat(201)]) {
        expect(terminalLine({ action, args: args(bad), options }, true), `${action} ${bad}`).toEqual({ action, ok: true });
      }
    }
  });
});

describe("a command on more findings than a subject holds", () => {
  const ids = Array.from({ length: 30 }, (_, i) => `N-0000${String(i).padStart(2, "0")}`);
  const track = "acme-corp/backend-service#12";

  it.each([
    ["finding dismiss", [ids], (text: string) => text],
    ["finding promote", [ids], (text: string) => `${text} ${track}`],
    ["finding take", [track, ids], (text: string) => `${track} ${text}`],
  ] as const)("%s names whole ids, how many more, and the whole ref", (action, args, line) => {
    const subject = terminalLine({ action, args, options: { track } }, true)?.subject ?? "";
    const kept = ids.filter((id) => subject.includes(id));
    expect(subject).toBe(line(`${kept.join(" ")} +${30 - kept.length} more`));
    expect(subject.length).toBeLessThanOrEqual(200);
    expect(line(`${ids.slice(0, kept.length + 1).join(" ")} +${29 - kept.length} more`).length).toBeGreaterThan(200);
  });

  it("holds all 20 ids of a promote beside a short track", () => {
    expect(terminalLine({ action: "finding promote", args: [ids.slice(0, 20)], options: { track: "o/r#1" } }, true)?.subject).toBe(`${ids.slice(0, 20).join(" ")} o/r#1`);
  });
});

describe("the options that leave no line", () => {
  it.each([
    ["runner", ["--peek"], ["--scheduled"]],
    ["clerk", ["--dry-run"]],
    ["janitor run", ["--dry-run"]],
    ["session restore", ["--dry-run"]],
    ["update", ["--scheduled"], ["--auto", "0".repeat(40)], ["--auto", ""], ["--from-page"]],
  ])("%s", async (name, ...options) => {
    const { klyro, lines } = await world();
    for (const option of options) await klyro([...name.split(" "), ...option], {}, () => {});
    expect(await lines()).toEqual([]);
    await klyro(name.split(" "), {}, () => {});
    expect(await lines()).toMatchObject([{ action: name, ok: true }]);
  });
});

describe("the terminal check", () => {
  it("needs standard input or output to be a terminal", () => {
    const tty = { isTTY: true };
    expect([atTerminal(tty, {}), atTerminal({}, tty), atTerminal(tty, tty)]).toEqual([true, true, true]);
    expect([atTerminal({}, {}), atTerminal({ isTTY: false }, { isTTY: false })]).toEqual([false, false]);
  });

  it("is made on the process's own streams", () => {
    const streams = [process.stdin, process.stdout] as const;
    const before = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
    const set = (stdin: boolean, stdout: boolean) => {
      for (const [i, value] of [stdin, stdout].entries()) Object.defineProperty(streams[i] as object, "isTTY", { value, configurable: true });
    };
    try {
      for (const [stdin, stdout, expected] of [[true, false, true], [false, true, true], [true, true, true], [false, false, false]] as const) {
        set(stdin, stdout);
        expect(defaultDeps().atTerminal?.(), `${stdin} ${stdout}`).toBe(expected);
      }
    } finally {
      for (const [i, descriptor] of before.entries()) {
        if (descriptor === undefined) delete (streams[i] as { isTTY?: boolean }).isTTY;
        else Object.defineProperty(streams[i] as object, "isTTY", descriptor);
      }
    }
  });
});

describe("the owner's commands in a terminal", () => {
  it("cannot run past the log through commander's parse", async () => {
    const { paths } = await world();
    const program = buildProgram({ env: {}, paths, run: fakeRunner(() => undefined).run, out: () => {}, fail: () => {}, interactive: async () => 0 });
    expect(() => program.parse(["node", "klyro", "away", "on"])).toThrow("parseAsync");
  });

  it("each leave one line", async () => {
    const { klyro, quietly, lines, seen } = await world();
    await quietly("track", "add", "o/r#1");
    await quietly("decision", "post", "--file", "-");
    expect(await lines()).toEqual([]);
    await klyro(["track", "set", "o/r#1", "requireSignature", "false"]);
    await klyro(["ticket", "status", "o/r#2", "new"]);
    await klyro(["config", "set", "maxWorkingSessions", "4"]);
    await klyro(["decision", "answer", "d1", "disk"]);
    await klyro(["away", "on"]);
    const common = { at: expect.any(String), actor: OWNER, signed: false, ok: true };
    expect(await lines()).toEqual([
      { ...common, action: "track set", subject: "o/r#1 requireSignature" },
      { ...common, action: "ticket status", subject: "o/r#2" },
      { ...common, action: "config set", subject: "maxWorkingSessions" },
      { ...common, action: "decision answer", subject: "d1" },
      { ...common, action: "away on" },
    ]);
    expect(seen).toMatchObject({ err: "", failed: 0 });
  });

  it("leave none in a session, without a terminal, when they only read, or when they are refused", async () => {
    const { klyro, quietly, lines } = await world();
    await quietly("track", "add", "o/r#1");
    const set = ["config", "set", "maxWorkingSessions", "4"];
    for (const env of [{ KLYRO_SESSION: "klyro-manager-x" }, { KLYRO_ROLE: "manager" }, { KLYRO_SESSION: "" }, { KLYRO_ROLE: "" }] as Array<Record<string, string>>) {
      await klyro(set, { env: { GITHUB_TOKEN: "t", ...env } });
    }
    await klyro(set, { atTerminal: () => false });
    // As the other suites build the program: no terminal check at all.
    const plain = await world();
    const program = buildProgram({ env: {}, paths: plain.paths, run: fakeRunner(() => undefined).run, out: () => {}, fail: () => {}, interactive: async () => 0 });
    await program.parseAsync(["node", "klyro", ...set]);
    expect(await plain.lines()).toEqual([]);
    await klyro(["track", "list"]);
    await expect(klyro(["config", "set", "maxWorkingSessions", "many"])).rejects.toThrow();
    await expect(klyro(["ticket", "status", "no-ticket", "ready"])).rejects.toThrow("is not an issue");
    await expect(klyro(["triage", "follow", "no-change"])).rejects.toThrow("is not a pull request");
    await expect(klyro(["ticket", "status"])).rejects.toThrow("missing required argument");
    expect(await lines()).toEqual([]);
  });

  it("leave a line with ok false when they call fail", async () => {
    const root = await tempDir();
    const { klyro, lines, seen } = await world({ root });
    await klyro(["update"]);
    expect(seen.failed).toBe(1);
    expect(await lines()).toMatchObject([{ action: "update", ok: false }]);
  });

  it("leave a line with ok false, and pass the same error on, when they throw one the web app does not know", async () => {
    const { klyro, lines, raw } = await world();
    const boom = new Error("boom");
    const caught = await klyro(["decision", "answer", M, M], {}, () => Promise.reject(boom)).catch((error: unknown) => error);
    expect(caught).toBe(boom);
    await expect(klyro(["session", "start", M, "o/r#2"])).rejects.not.toBeInstanceOf(Refusal);
    expect(await lines()).toEqual([
      { at: expect.any(String), actor: OWNER, signed: false, action: "decision answer", ok: false },
      { at: expect.any(String), actor: OWNER, signed: false, action: "session start", subject: "o/r#2", ok: false },
    ]);
    expect(await raw()).not.toContain("MARKER");
  });

  it.each<[string, (file: string) => Promise<unknown>, number]>([
    ["cannot be written", (file) => mkdir(file, { recursive: true }), 0],
    ["is held by another process", (file) => writeFile(`${file}.lock`, `${process.pid}\n`), 2_000],
  ])("end as before when the log %s", async (_, spoil, waited) => {
    const boom = new Error("boom");
    const name = ["track", "name", "o/r#1", M];
    const good = await world();
    const bad = await world();
    for (const { quietly } of [good, bad]) await quietly("track", "add", "o/r#1");
    await mkdir(bad.paths.stateDir, { recursive: true });
    await spoil(activityLogFile(bad.paths.stateDir));
    for (const w of [good, bad]) w.seen.out = "";
    const start = bad.clock.now();
    await good.klyro(name);
    await bad.klyro(name);
    expect(bad.seen).toMatchObject({ out: good.seen.out, failed: 0 });
    expect(good.seen.out).not.toBe("");
    expect(good.seen.err).toBe("");
    expect(bad.seen.err).toMatch(/^klyro: the activity log has no line for this change: [^\n]+\n$/);
    expect(bad.seen.err).not.toContain("MARKER");
    expect(bad.clock.now() - start).toBeGreaterThanOrEqual(waited);
    bad.seen.err = "";
    expect(await bad.klyro(name, {}, () => Promise.reject(boom)).catch((error: unknown) => error)).toBe(boom);
    expect(bad.seen.err).toMatch(/^[^\n]+\n$/);
    expect(bad.seen.err).not.toContain("MARKER");
  });
});
