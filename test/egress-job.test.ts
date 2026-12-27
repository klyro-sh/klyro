/** When `klyro install`, `klyro uninstall` and `./zuke setup` count the egress proxy's job (klyro-sh/klyro#838). */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { egressFile } from "../src/egress/session-file.js";
import { allJobsInstalled, type InstallDeps, installJobs, jobSpecs, uninstallJobs } from "../src/install.js";
import { renderPlist } from "../src/platform/launchd.js";
import { renderUnits } from "../src/platform/systemd.js";
import type { JobSpec, Scheduler } from "../src/platform/types.js";
import { tempPaths } from "./helpers.js";

const FIVE = ["runner", "clerk", "inbox", "daily", "autoupdate"];

async function machine(options: { config?: string; scheduled?: string[] } = {}) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  if (options.config !== undefined) await writeFile(paths.configFile, options.config);
  const jobs = new Set(options.scheduled ?? []);
  const written: JobSpec[] = [];
  const removed: string[] = [];
  const scheduler: Scheduler = {
    kind: "launchd",
    install: async (job) => {
      written.push(job);
      jobs.add(job.name);
    },
    uninstall: async (name) => {
      removed.push(name);
      jobs.delete(name);
    },
    status: async (name) => ({ name, installed: jobs.has(name), loaded: jobs.has(name), running: false }),
  };
  const deps: InstallDeps = { scheduler: () => scheduler, env: { PATH: "/usr/bin" }, paths, node: "/n", bin: "/b" };
  const leaveFile = async (session = "klyro-worker-o-r-1-abc123") => {
    const file = egressFile(paths.stateDir, session);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "{}");
  };
  return { paths, deps, scheduler, jobs, written, removed, leaveFile, names: () => written.map((job) => job.name) };
}

const setting = (egressProxy: boolean) => JSON.stringify({ sessions: { network: { egressProxy } } });
const aboutEgress = (lines: string[]) => lines.filter((line) => line.includes("egress"));

describe("klyro install", () => {
  it("with the setting off, on a machine without the job, does and says what it did before the job existed", async () => {
    const m = await machine();
    expect(await installJobs(m.deps)).toEqual([
      "installed runner: every 5 minutes, runs when runner.intervalMinutes is up (launchd)",
      "installed clerk: every 10 minutes (launchd)",
      "installed inbox: kept running (launchd)",
      "installed daily: every 60 minutes (launchd)",
      "installed autoupdate: every 10 minutes (launchd)",
      `logs in ${m.paths.logsDir}`,
    ]);
    expect(m.written).toEqual(jobSpecs(m.deps));
    expect(m.names()).toEqual(FIVE);
    expect(m.removed).toEqual([]);
    expect(await uninstallJobs(m.deps)).toEqual(FIVE.map((name) => `removed ${name}`));
    expect(m.removed).toEqual(FIVE);
  });

  it("with it on writes a sixth job, kept running, with more lookup threads than the others", async () => {
    const m = await machine({ config: setting(true) });
    expect(aboutEgress(await installJobs(m.deps))).toEqual(["installed egress: kept running (launchd)"]);
    expect(m.names()).toEqual([...FIVE, "egress"]);
    const egress = m.written.at(-1)!;
    expect(egress).toEqual({ name: "egress", program: ["/n", "/b", "egress", "serve"], env: { PATH: "/usr/bin", UV_THREADPOOL_SIZE: "64" } });
    for (const job of m.written.slice(0, -1)) expect(job.env).toEqual({ PATH: "/usr/bin" });
    // Both schedulers take the variable.
    expect(renderPlist(egress, "/logs")).toMatch(/UV_THREADPOOL_SIZE<\/key>\s*<string>64</);
    expect(renderUnits(egress, "/logs").service).toContain("UV_THREADPOOL_SIZE=64");
    expect(aboutEgress(await uninstallJobs(m.deps))).toEqual(["removed egress"]);
    expect([...m.jobs]).toEqual([]);
  });

  it("with it off again removes the job, once", async () => {
    const m = await machine({ config: setting(false), scheduled: [...FIVE, "egress"] });
    expect(aboutEgress(await installJobs(m.deps))).toEqual(["removed egress"]);
    expect(m.names()).toEqual(FIVE);
    expect(m.removed).toEqual(["egress"]);
    expect(aboutEgress(await installJobs(m.deps))).toEqual([]);
  });

  it.each([[[...FIVE, "egress"]], [[]]])("with it off keeps the job while a session's egress file is left, with %j scheduled", async (scheduled) => {
    const m = await machine({ config: setting(false), scheduled });
    await m.leaveFile();
    expect(aboutEgress(await installJobs(m.deps))).toEqual([
      "installed egress: kept running (launchd)",
      "sessions.network.egressProxy is off, but sessions still use egress; `klyro install` removes it once they have ended",
    ]);
    expect(m.names()).toEqual([...FIVE, "egress"]);
    expect(m.removed).toEqual([]);
  });

  it.each([[["egress"]], [[]]])("with a config that cannot be read leaves the job as it is, and says so, with %j scheduled", async (scheduled) => {
    const m = await machine({ config: "{", scheduled });
    await m.leaveFile();
    expect(aboutEgress(await installJobs(m.deps))).toEqual([expect.stringContaining("left egress as it is: the config cannot be read")]);
    expect(m.names()).toEqual(FIVE);
    expect(m.removed).toEqual([]);
    expect(m.jobs.has("egress")).toBe(scheduled.length > 0);
  });
});

it("./zuke setup takes the jobs for installed without egress only while the setting is off", async () => {
  for (const [config, scheduled, installed] of [
    [setting(true), FIVE, false],
    [setting(true), [...FIVE, "egress"], true],
    [setting(false), FIVE, true],
    ["{", FIVE, true],
    [setting(false), FIVE.slice(1), false],
  ] as const) {
    const m = await machine({ config, scheduled: [...scheduled] });
    expect(await allJobsInstalled(m.scheduler, m.paths.configFile)).toBe(installed);
  }
});
