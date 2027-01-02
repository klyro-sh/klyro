import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createClerk } from "../src/context.js";
import { type Signal, signalsFile } from "../src/pipeline/signals.js";
import { parseTicketRef } from "../src/refs.js";
import type * as Runtimes from "../src/runtimes/index.js";
import type { AgentRuntime, WeeklyUsage } from "../src/runtimes/types.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

/** What each runtime id answers; an id without an entry has no `weeklyUsage`. */
const readings = new Map<string, () => Promise<WeeklyUsage | undefined>>();
/** The ids asked, with what they were given, in order. */
const asked: Array<[id: string, stateDir: string, now: number]> = [];

vi.mock("../src/runtimes/index.js", async (importOriginal) => {
  const runtimes = await importOriginal<typeof Runtimes>();
  const resolveRuntime = (...args: Parameters<typeof runtimes.resolveRuntime>): AgentRuntime => {
    const { weeklyUsage: _real, ...runtime } = runtimes.resolveRuntime(...args) as AgentRuntime;
    const id = args[1];
    const answer = readings.get(id);
    if (answer === undefined) return runtime;
    const weeklyUsage = (stateDir: string, now: number) => {
      asked.push([id, stateDir, now]);
      return answer();
    };
    return { ...runtime, weeklyUsage };
  };
  return { ...runtimes, resolveRuntime };
});

const HOUR = 60 * 60_000;
const TRACK = "o/r#1";

/** Runs the clerk createClerk builds, with `runtimes` in the config and `before` in signals.json, and gives the signals after it. */
async function runClerk(runtimes: Record<string, unknown>, before: readonly Signal[] = []) {
  const paths = await tempPaths();
  const clock = new FakeClock();
  const gh = new FakeGitHub();
  gh.addIssue(TRACK, { labels: ["klyro:track"] });
  await mkdir(dirname(paths.configFile), { recursive: true });
  await mkdir(paths.stateDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ runtimes }));
  await writeFile(signalsFile(paths.stateDir), JSON.stringify({ version: 1, signals: before }));
  await new TrackRegistry(join(paths.configDir, "tracks.json")).add(parseTicketRef(TRACK), new Date(clock.now()));
  const { run } = fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running" } : undefined));
  const clerk = await createClerk({ env: { GITHUB_TOKEN: "t" }, paths, run, github: { fetch: gh.fetch, throttle: false }, clock, readComputer: async () => ({}) });
  await clerk.run();
  const { signals } = JSON.parse(await readFile(signalsFile(paths.stateDir), "utf8")) as { signals: Signal[] };
  return { signals, now: clock.now(), stateDir: paths.stateDir };
}

const half = async (): Promise<WeeklyUsage> => ({ usedPercent: 50, resetsAt: new FakeClock().now() + 84 * HOUR, at: 0 });
const record = (runtime: "claude-code" | "codex", at: number): Signal => ({ kind: "usage-running-out", runtime, used: 50, count: 100, level: 100, since: at, raisedAt: at });

describe("the weekly usage the clerk of createClerk reads", () => {
  beforeEach(() => {
    readings.clear();
    asked.length = 0;
  });

  it("is asked of the first runtime of each kind alone, and once", async () => {
    for (const id of ["claude-code", "first", "second", "other"]) readings.set(id, half);
    const { signals, now, stateDir } = await runClerk({ first: { kind: "codex" }, second: { kind: "codex" }, other: { kind: "claude-code" } });
    expect(asked).toEqual([
      ["claude-code", stateDir, now],
      ["first", stateDir, now],
    ]);
    expect(signals).toEqual([record("claude-code", now), record("codex", now)]);
  });

  it("keeps the signal of a kind whose reading throws, and only that one as it was", async () => {
    readings.set("claude-code", () => Promise.reject(new Error("no reading")));
    readings.set("codex", half);
    const { signals, now } = await runClerk({ codex: { kind: "codex" } }, [record("claude-code", 1)]);
    expect(signals).toEqual([record("claude-code", 1), record("codex", now)]);
  });

  it("raises nothing for a runtime that cannot tell it", async () => {
    expect((await runClerk({ codex: { kind: "codex" } })).signals).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("removes the signal of a kind that is no longer configured", async () => {
    readings.set("claude-code", half);
    const { signals } = await runClerk({}, [record("claude-code", 1), record("codex", 1)]);
    expect(signals).toEqual([record("claude-code", 1)]);
  });
});
