import { mkdir, readFile, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { loadConfig, parseConfig } from "../src/config.js";
import { JOBS } from "../src/install.js";
import { PipelineRunner } from "../src/pipeline/runner.js";
import { runnerDue, runnerTickFile, takeRunnerTick } from "../src/pipeline/runner-tick.js";
import { RUNNER_TICK_MINUTES } from "../src/web/shared.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

// A worker's sandbox refuses the real uptime (EPERM).
vi.mock("node:os", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:os")>()), uptime: () => 30 * 24 * 3600 }));

const MIN = 60_000;
const LONG_UP = () => 30 * 24 * 3600;

async function world(intervalMinutes?: number) {
  const paths = await tempPaths();
  await mkdir(paths.stateDir, { recursive: true });
  const clock = new FakeClock(Date.UTC(2026, 11, 22, 12, 0));
  const deps = { env: { GITHUB_TOKEN: "t" }, paths, clock, run: fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run };
  const set = async (minutes: number) => {
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ runner: { intervalMinutes: minutes } }));
  };
  if (intervalMinutes !== undefined) await set(intervalMinutes);
  /** Which of the next `n` ticks run. */
  const ticks = async (n: number) => {
    const ran: boolean[] = [];
    for (let i = 0; i < n; i++) {
      ran.push(await takeRunnerTick(deps, LONG_UP));
      clock.advance(RUNNER_TICK_MINUTES * MIN);
    }
    return ran;
  };
  return { paths, clock, deps, set, ticks };
}

describe("the runner job's ticks", () => {
  it("run every 15 minutes by default, and at every tick with 5", async () => {
    expect(JOBS.find((j) => j.name === "runner")).toMatchObject({ args: ["runner", "--scheduled"], intervalSeconds: 300 });
    expect(await (await world()).ticks(7)).toEqual([true, false, false, true, false, false, true]);
    expect(await (await world(5)).ticks(3)).toEqual([true, true, true]);
  });

  it("follow a changed interval at the next tick", async () => {
    const w = await world(60);
    expect(await w.ticks(3)).toEqual([true, false, false]);
    await w.set(5);
    expect(await w.ticks(2)).toEqual([true, true]);
  });

  it("run at once after the machine started, after a clock set back, and when the record is unreadable", async () => {
    const now = Date.UTC(2026, 11, 22, 12, 0);
    expect(runnerDue(now - 5 * MIN, 15, now, 0)).toBe(false);
    expect(runnerDue(now - 5 * MIN, 15, now, now - MIN)).toBe(true);
    expect(runnerDue(now + MIN, 15, now, 0)).toBe(true);
    // A tick a little early still counts.
    expect(runnerDue(now - 15 * MIN + 30_000, 15, now, 0)).toBe(true);
    const w = await world();
    expect(await takeRunnerTick(w.deps, LONG_UP)).toBe(true);
    expect(JSON.parse(await readFile(runnerTickFile(w.paths.stateDir), "utf8"))).toEqual({ lastRunAt: "2026-12-22T12:00:00.000Z" });
    expect(await takeRunnerTick(w.deps, LONG_UP)).toBe(false);
    for (const text of ["{", '{"lastRunAt":"soon"}']) {
      await writeFile(runnerTickFile(w.paths.stateDir), text);
      expect(await takeRunnerTick(w.deps, LONG_UP), text).toBe(true);
    }
  });

  it("take 5 to 60 minutes", async () => {
    for (const bad of [4, 61, 7.5]) expect(() => parseConfig({ runner: { intervalMinutes: bad } })).toThrow();
    const w = await world(60);
    expect((await loadConfig(w.paths.configFile)).config.runner.intervalMinutes).toBe(60);
  });
});

describe("klyro runner --scheduled", () => {
  let run: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    run = vi.spyOn(PipelineRunner.prototype, "run").mockResolvedValue({ kind: "nothing", notes: [] });
  });
  afterEach(() => run.mockRestore());

  it("runs when due and is silent when not, while a run by hand always runs", async () => {
    const w = await world();
    const klyro = async (...args: string[]) => {
      let output = "";
      const io = { ...w.deps, out: (t: string) => { output += t; }, fail: () => {}, interactive: async () => 0 };
      await buildProgram(io as unknown as Parameters<typeof buildProgram>[0]).parseAsync(["node", "klyro", "runner", ...args]);
      return output;
    };
    expect(await klyro("--scheduled")).toBe("NOTHING READY\n");
    expect(run).toHaveBeenCalledTimes(1);
    expect(await klyro()).toBe("NOTHING READY\n");
    expect(run).toHaveBeenCalledTimes(2);
    expect(await klyro("--scheduled")).toBe("");
    expect(run).toHaveBeenCalledTimes(2);
    await expect(klyro("--scheduled", "--peek")).rejects.toThrow("cannot be combined");
    await expect(klyro("--scheduled", "--ticket", "o/r#2")).rejects.toThrow("cannot be combined");
  });
});
