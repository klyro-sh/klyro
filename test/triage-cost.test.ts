import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { runDoctor } from "../src/doctor.js";
import { FrictionLog } from "../src/friction.js";
import { writeScorecard } from "../src/scorecard.js";
import { TRIAGE_SESSION } from "../src/sessions/service.js";
import { describeRun, forcedStartsToday, newestTriageStart, failureStartsSince, readTriageRuns, recordTriageStart, recordTriageStartForFailures, recordTriageStartForPulls, triagePause, type TriageRun } from "../src/triage-cost.js";
import { claudeTranscripts } from "../src/runtimes/claude-code/transcripts.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const HOUR = 60 * 60_000;

/** The Claude source over `projectsDir`. */
const claude = (projectsDir: string) => claudeTranscripts({ CLAUDE_CONFIG_DIR: dirname(projectsDir) }, "/home/owner");
const DAY = 24 * HOUR;

/** A transcript line as Claude Code writes it, reduced to what Klyro reads. */
function assistant(at: number, requestId: string, usage: Record<string, number>): string {
  return JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), requestId, message: { id: `m-${requestId}`, usage } });
}

function run(startedAt: number, acted: number): TriageRun {
  return { startedAt, pending: 1, handled: { fixed: acted, pr: 0, issue: 0, duplicate: 0, declined: 0 }, acted };
}

describe("triage runs", () => {
  it("credits each handled entry and each transcript to the run that started before it", async () => {
    const clock = new FakeClock();
    const stateDir = await tempDir();
    const projectsDir = join(await tempDir(), "projects");
    const log = new FrictionLog({ stateDir, clock });
    const a = await log.add({ session: "w", what: "a", status: "open" });
    const b = await log.add({ session: "w", what: "b", status: "open" });
    const c = await log.add({ session: "w", what: "c", status: "open" });

    const first = clock.now();
    await recordTriageStart(stateDir, first, 3);
    clock.advance(HOUR);
    await log.handle(a, "pr", "https://github.com/o/klyro/pull/1", TRIAGE_SESSION);
    await log.handle(b, "duplicate", a, TRIAGE_SESSION);
    // The owner's own handling is not the triage's work.
    await log.handle(c, "fixed", "by hand", "owner");

    clock.advance(DAY);
    const second = clock.now();
    await recordTriageStart(stateDir, second, 1);
    clock.advance(HOUR);
    await log.handle(c, "declined", "expected", TRIAGE_SESSION);

    const project = join(projectsDir, join(stateDir, "triage").replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(project, { recursive: true });
    await writeFile(
      join(project, "one.jsonl"),
      [
        JSON.stringify({ type: "user", timestamp: new Date(first + 1000).toISOString() }),
        assistant(first + 2000, "r1", { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 50 }),
        // A second content block of the same response repeats its usage.
        assistant(first + 2000, "r1", { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 50 }),
        assistant(first + 3000, "r2", { input_tokens: 5, cache_read_input_tokens: 1000, output_tokens: 20 }),
        "not json",
      ].join("\n"),
    );

    // A subagent the triage started writes its own transcript under the session's folder.
    await mkdir(join(project, "session-1", "subagents"), { recursive: true });
    await writeFile(join(project, "session-1", "subagents", "agent-a.jsonl"), assistant(first + 4000, "r3", { input_tokens: 100, output_tokens: 30 }));

    const runs = await readTriageRuns({ stateDir, friction: await log.read(), transcripts: claude(projectsDir) });
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({ startedAt: first, pending: 3, acted: 1, usage: { requests: 3, inputTokens: 2115, outputTokens: 100 } });
    const cheap = await readTriageRuns({ stateDir, friction: await log.read(), transcripts: claude(projectsDir), usage: false });
    expect(cheap[0]?.usage).toBeUndefined();
    expect(cheap[0]?.acted).toBe(1);
    expect(runs[0]?.handled).toMatchObject({ pr: 1, duplicate: 1, fixed: 0 });
    expect(runs[1]).toMatchObject({ startedAt: second, acted: 0, handled: { declined: 1 } });
    expect(runs[1]?.usage).toBeUndefined();
  });

  it("counts only today's forced starts toward the cap, in the owner's time zone, and reads lines without the field", async () => {
    const stateDir = await tempDir();
    // 23:30 in Sofia on 11 December.
    const now = Date.parse("2026-12-11T21:30:00Z");
    const line = (at: string, rest: object) => JSON.stringify({ at: Date.parse(at), pending: 1, ...rest });
    await writeFile(
      join(stateDir, "triage-runs.jsonl"),
      [
        // Still 10 December in Sofia, then 11 December there but not in UTC.
        line("2026-12-10T21:30:00Z", { forced: true }),
        line("2026-12-10T22:30:00Z", { forced: true }),
        line("2026-12-11T10:00:00Z", {}),
        line("2026-12-11T11:00:00Z", { forced: false }),
        line("2026-12-11T12:00:00Z", { forced: "true" }),
        line("2026-12-11T13:00:00Z", { forced: true }),
        "",
      ].join("\n"),
    );
    expect(await forcedStartsToday(stateDir, now, "Europe/Sofia")).toBe(2);
    expect(await forcedStartsToday(stateDir, now, "UTC")).toBe(1);
    expect(await forcedStartsToday(await tempDir(), now, "UTC")).toBe(0);
    expect(await readTriageRuns({ stateDir, friction: [], transcripts: claude(join(await tempDir(), "projects")) })).toHaveLength(6);
  });

  it("reads a transcript again only when it changed", async () => {
    const stateDir = await tempDir();
    const projectsDir = join(await tempDir(), "projects");
    const at = Date.parse("2026-12-11T12:00:00Z");
    await recordTriageStart(stateDir, at, 1);
    const project = join(projectsDir, join(stateDir, "triage").replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(project, { recursive: true });
    const file = join(project, "one.jsonl");
    const write = async (output: number, mtime: number) => {
      await writeFile(file, assistant(at + 1000, "r1", { input_tokens: 1, output_tokens: output }));
      await utimes(file, new Date(mtime), new Date(mtime));
    };
    const output = async () => (await readTriageRuns({ stateDir, friction: [], transcripts: claude(projectsDir) }))[0]?.usage?.outputTokens;
    await write(10, at);
    expect(await output()).toBe(10);
    // Same size and time: the kept sum, so the file was not read.
    await write(20, at);
    expect(await output()).toBe(10);
    await write(20, at + 1000);
    expect(await output()).toBe(20);
  });

  it("without a transcript source, reads no file and says the runtime reports no token usage", async () => {
    const stateDir = await tempDir();
    const projectsDir = join(await tempDir(), "projects");
    const at = Date.parse("2026-12-11T12:00:00Z");
    await recordTriageStart(stateDir, at, 1);
    const project = join(projectsDir, join(stateDir, "triage").replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "one.jsonl"), assistant(at + 1000, "r1", { input_tokens: 1, output_tokens: 2 }));
    const runs = await readTriageRuns({ stateDir, friction: [] });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.usage).toBeUndefined();
    expect(describeRun(runs[0] as TriageRun, () => "11 Dec")).toBe("- 11 Dec: 1 waited; handled none; spend unknown (runtime reports no token usage).");
    // The same transcript, read through a source, has a spend: so without one it was not read.
    expect((await readTriageRuns({ stateDir, friction: [], transcripts: claude(projectsDir) }))[0]?.usage).toEqual({ requests: 1, inputTokens: 1, outputTokens: 2 });
    // With a source and no transcript, today's text stands.
    const none = await readTriageRuns({ stateDir, friction: [], transcripts: claude(join(await tempDir(), "projects")) });
    expect(describeRun(none[0] as TriageRun, () => "11 Dec")).toBe("- 11 Dec: 1 waited; handled none; spend unknown (no transcript found).");
  });

  it("counts a malformed usage field as 0 and does not throw on a null usage", async () => {
    const stateDir = await tempDir();
    const projectsDir = join(await tempDir(), "projects");
    const at = Date.parse("2026-12-11T12:00:00Z");
    await recordTriageStart(stateDir, at, 1);
    const project = join(projectsDir, join(stateDir, "triage").replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(project, { recursive: true });
    const line = (requestId: string, usage: unknown) => JSON.stringify({ type: "assistant", timestamp: new Date(at + 1000).toISOString(), requestId, message: { usage } });
    await writeFile(
      join(project, "one.jsonl"),
      [
        line("r1", { input_tokens: -5, output_tokens: 1 }),
        line("r2", { input_tokens: 1.5, output_tokens: 1 }),
        line("r3", { input_tokens: "7", output_tokens: 1 }),
        line("r4", null),
        line("r5", { input_tokens: 4, output_tokens: 1 }),
      ].join("\n"),
    );
    const runs = await readTriageRuns({ stateDir, friction: [], transcripts: claude(projectsDir) });
    expect(runs[0]?.usage).toEqual({ requests: 4, inputTokens: 4, outputTokens: 4 });
  });

  it("names the runtime a run started on and the models it used", async () => {
    const stateDir = await tempDir();
    const projectsDir = join(await tempDir(), "projects");
    const at = Date.parse("2026-12-17T12:00:00Z");
    const project = join(projectsDir, join(stateDir, "triage").replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(project, { recursive: true });
    const reply = (id: string, model?: string) =>
      JSON.stringify({ type: "assistant", timestamp: new Date(at + 1000).toISOString(), requestId: id, message: { ...(model !== undefined ? { model } : {}), usage: { input_tokens: 1, output_tokens: 2 } } });
    const write = (...lines: string[]) => writeFile(join(project, `${lines.length}.jsonl`), lines.join("\n"));
    const read = async (transcripts = claude(projectsDir)) => (await readTriageRuns({ stateDir, friction: [], transcripts }))[0] as TriageRun;

    await recordTriageStart(stateDir, at, 3, false, "second");
    expect(JSON.parse(await readFile(join(stateDir, "triage-runs.jsonl"), "utf8"))).toEqual({ at, pending: 3, runtime: "second" });
    const none = claude(join(await tempDir(), "projects"));
    expect(describeRun(await read(none), () => "17 Dec")).toBe("- 17 Dec: 3 waited; handled none; spend unknown (no transcript found) on second.");
    expect(describeRun((await readTriageRuns({ stateDir, friction: [] }))[0] as TriageRun, () => "17 Dec")).toBe(
      "- 17 Dec: 3 waited; handled none; spend unknown (runtime reports no token usage) on second.",
    );

    // A request without a model adds none.
    await write(reply("r1", "claude-sonnet-5-5"), reply("r2"));
    expect((await read()).models).toEqual(["claude-sonnet-5-5"]);
    await write(reply("r3", "claude-sonnet-5-5"), reply("r4", "claude-haiku-5-5"), reply("r5", "claude-haiku-5-5"));
    const run = await read();
    expect(run).toMatchObject({ runtime: "second", models: ["claude-haiku-5-5", "claude-sonnet-5-5"] });
    expect(describeRun(run, () => "17 Dec")).toBe("- 17 Dec: 3 waited; handled none; 5 model requests, 5 input and 10 output tokens on second (claude-haiku-5-5, claude-sonnet-5-5).");
    expect(describeRun({ ...run, models: ["a", "b", "c", "d", "e"] }, () => "17 Dec")).toMatch(/ on second \(a, b, c, d, e\)\.$/);
    expect(describeRun({ ...run, models: ["a", "b", "c", "d", "e", "f", "g"] }, () => "17 Dec")).toMatch(/ on second \(a, b, c, d, e, \+2 more\)\.$/);
  });

  it("prints a run line without a runtime, or with one that is no runtime id, as before", async () => {
    const at = Date.parse("2026-12-17T12:00:00Z");
    for (const extra of [{}, { runtime: "a|b" }, { runtime: 7 }]) {
      const stateDir = await tempDir();
      const projectsDir = join(await tempDir(), "projects");
      await writeFile(join(stateDir, "triage-runs.jsonl"), `${JSON.stringify({ at, pending: 1, ...extra })}\n`);
      const project = join(projectsDir, join(stateDir, "triage").replace(/[^A-Za-z0-9]/g, "-"));
      await mkdir(project, { recursive: true });
      await writeFile(join(project, "one.jsonl"), assistant(at + 1000, "r1", { input_tokens: 1, output_tokens: 2 }));
      const [run] = await readTriageRuns({ stateDir, friction: [], transcripts: claude(projectsDir) });
      expect(run).not.toHaveProperty("runtime");
      expect(run).not.toHaveProperty("models");
      expect(describeRun(run as TriageRun, () => "17 Dec")).toBe("- 17 Dec: 1 waited; handled none; 1 model requests, 1 input and 2 output tokens.");
    }
  });

  it("pauses after the set number of idle runs in a row, never with 0, and counts from the last resume", () => {
    const runs = [run(1, 2), run(2, 0), run(3, 0), run(4, 0)];
    expect(triagePause(runs, 3, Number.NEGATIVE_INFINITY)).toEqual({ paused: true, idleRuns: 3 });
    expect(triagePause(runs, 4, Number.NEGATIVE_INFINITY)).toEqual({ paused: false, idleRuns: 3 });
    expect(triagePause(runs, 0, Number.NEGATIVE_INFINITY).paused).toBe(false);
    expect(triagePause(runs, 3, 2)).toEqual({ paused: false, idleRuns: 2 });
    expect(triagePause([...runs, run(5, 1)], 3, Number.NEGATIVE_INFINITY)).toEqual({ paused: false, idleRuns: 0 });
    // A run still working is not idle yet.
    expect(triagePause(runs, 3, Number.NEGATIVE_INFINITY, true)).toEqual({ paused: false, idleRuns: 2 });
  });

  it("leaves a run for pull requests out of the stop rule, also while it is the run in flight", () => {
    const pulls = (startedAt: number, acted = 0): TriageRun => ({ ...run(startedAt, acted), pending: 0, pulls: 1 });
    const never = Number.NEGATIVE_INFINITY;
    // Neither idle, nor the end of a row of idle runs, whatever it did.
    expect(triagePause([run(1, 0), pulls(2), run(3, 0), pulls(4, 1)], 2, never)).toEqual({ paused: true, idleRuns: 2 });
    expect(triagePause([run(1, 0), pulls(2), pulls(3)], 2, never)).toEqual({ paused: false, idleRuns: 1 });
    // In flight, it is the one dropped: the finished run before it still counts.
    expect(triagePause([run(1, 0), run(2, 0), pulls(3)], 2, never, true)).toEqual({ paused: true, idleRuns: 2 });
    expect(triagePause([run(1, 0), pulls(2), run(3, 0)], 2, never, true)).toEqual({ paused: false, idleRuns: 1 });
  });

  it("records the pull requests a run was for, prints them, and does not count it as the newest start", async () => {
    const stateDir = await tempDir();
    await recordTriageStart(stateDir, 1, 2);
    await recordTriageStartForPulls(stateDir, { at: 5, runtime: "claude-code", pulls: 2 });
    await recordTriageStartForPulls(stateDir, { at: 6, runtime: "claude-code", pulls: 1 });
    expect(await newestTriageStart(stateDir)).toBe(1);
    const runs = await readTriageRuns({ stateDir, friction: [], usage: false });
    expect(runs.map((r) => r.pulls)).toEqual([undefined, 2, 1]);
    expect(runs.map((r) => describeRun(r, () => "17 Dec").split(";")[0])).toEqual(["- 17 Dec: 2 waited", "- 17 Dec: for 2 pull requests", "- 17 Dec: for 1 pull request"]);
  });

  it("treats a run for failures on main as one for pull requests: out of the stop rule and of the newest start", async () => {
    const failures = (startedAt: number, acted = 0): TriageRun => ({ ...run(startedAt, acted), pending: 0, failures: 1 });
    const never = Number.NEGATIVE_INFINITY;
    expect(triagePause([run(1, 0), failures(2), run(3, 0), failures(4, 1)], 2, never)).toEqual({ paused: true, idleRuns: 2 });
    expect(triagePause([run(1, 0), failures(2), failures(3)], 2, never)).toEqual({ paused: false, idleRuns: 1 });
    expect(triagePause([run(1, 0), run(2, 0), failures(3)], 2, never, true)).toEqual({ paused: true, idleRuns: 2 });

    const stateDir = await tempDir();
    expect(await failureStartsSince(stateDir, 0)).toBe(0);
    await recordTriageStart(stateDir, 1, 2);
    await recordTriageStartForFailures(stateDir, { at: 5, runtime: "claude-code", failures: 2 });
    await recordTriageStartForFailures(stateDir, { at: 6, runtime: "claude-code", failures: 1 });
    expect(await newestTriageStart(stateDir)).toBe(1);
    expect(await failureStartsSince(stateDir, 5)).toBe(1);
    const runs = await readTriageRuns({ stateDir, friction: [], usage: false });
    expect(runs.map((r) => r.failures)).toEqual([undefined, 2, 1]);
    expect(runs.map((r) => describeRun(r, () => "17 Dec").split(";")[0])).toEqual(["- 17 Dec: 2 waited", "- 17 Dec: for 2 failures on main", "- 17 Dec: for 1 failure on main"]);
  });
});

describe("the triage stop rule", () => {
  async function setup() {
    const paths = await tempPaths();
    const clock = new FakeClock();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC", selfImprovement: { triageStopAfter: 2 } }));
    const log = new FrictionLog({ stateDir: paths.stateDir, clock });
    await log.add({ session: "w", what: "waits", status: "open" });
    // Two earlier runs that only declined.
    for (const at of [clock.now() - 3 * DAY, clock.now() - 2 * DAY]) await recordTriageStart(paths.stateDir, at, 1);
    const tmux: string[][] = [];
    const runner = fakeRunner((program, args) => {
      if (program !== "tmux") return undefined;
      tmux.push([...args]);
      return { code: args.includes("list-panes") || args.includes("list-sessions") ? 1 : 0, stderr: "no server running" };
    });
    let out = "";
    const cli = (args: string[]) => {
      out = "";
      return buildProgram({
        env: { CLAUDE_CONFIG_DIR: paths.stateDir },
        paths,
        clock,
        run: runner.run,
        out: (t) => {
          out += t;
        },
        fail: () => {},
        interactive: async () => 0,
      })
        .parseAsync(["node", "klyro", ...args])
        .then(() => out);
    };
    return { paths, clock, cli, tmux };
  }

  it("stops starting the triage, says so in doctor and the scorecard, and resumes on --resume", async () => {
    const { paths, clock, cli, tmux } = await setup();

    expect(await cli(["triage", "--if-due"])).toBe(
      "triage: paused: the last 2 runs fixed nothing and opened no PR or issue. Resume it in System > Health, or run `klyro triage --resume`.\n",
    );
    expect(tmux.some((a) => a.includes("new-session"))).toBe(false);

    const doctor = await runDoctor({ env: { CLAUDE_CONFIG_DIR: paths.stateDir }, paths, run: fakeRunner(() => undefined).run, platform: "darwin", nodeVersion: "v26.0.0" });
    expect(doctor.find((c) => c.name === "triage")).toMatchObject({ status: "warn", detail: expect.stringContaining("paused"), fixes: [{ kind: "action", action: "triage-resume", command: "klyro triage --resume" }] });

    const scorecard = await cli(["scorecard"]);
    expect(scorecard).toContain("## Triage cost");
    expect(scorecard).toContain("- Runs: 2; entries fixed or sent as a PR or issue: 0; tokens: 0 (spend unknown for 2 runs).");
    expect(scorecard).toContain("- Paused: the last 2 runs acted on nothing.");

    const resumed = await cli(["triage", "--resume"]);
    expect(resumed).toBe("triage: resumed; the stop rule counts runs from now\ntriage: started klyro-triage for 1 entry\n");
    expect(tmux.some((a) => a.includes("new-session") && a.includes(TRIAGE_SESSION))).toBe(true);
    clock.advance(DAY);
    const after = await runDoctor({ env: { CLAUDE_CONFIG_DIR: paths.stateDir }, paths, run: fakeRunner(() => undefined).run, platform: "darwin", nodeVersion: "v26.0.0" });
    expect(after.find((c) => c.name === "triage")).toMatchObject({ status: "ok", detail: "3 runs recorded" });
  });

  it("leaves the scorecard's triage section empty when nothing ran", async () => {
    const stateDir = await tempDir();
    const empty = { list: async () => [] };
    const result = await writeScorecard({
      registry: empty,
      events: { read: async () => [] },
      decisions: empty,
      friction: { read: async () => [] },
      findings: { list: async () => [] },
      clock: new FakeClock(),
      stateDir,
      timeZone: "UTC",
    });
    expect(result.text).toContain("## Triage cost\n\n- No triage runs.\n");
  });
});
