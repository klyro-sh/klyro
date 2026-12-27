import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { AUTO_TICK_MINUTES, CLERK_TICK_MINUTES, RUNNER_TICK_MINUTES } from "./web/shared.js";
import type { Env, KlyroPaths } from "./paths.js";
import type { JobSpec, Scheduler } from "./platform/types.js";
import { loadConfig } from "./config.js";
import { egressFile } from "./egress/session-file.js";
import { isNotFound } from "./fsutil.js";
import { recordCredentialFiles } from "./sessions/credential-files.js";

export interface InstallDeps {
  readonly scheduler: () => Scheduler;
  readonly env: Env;
  readonly paths: KlyroPaths;
  /** The Node binary running Klyro now; jobs use the same one. */
  readonly node: string;
  /** Absolute path of Klyro's compiled entry point, dist/bin.js. */
  readonly bin: string;
}

/** One job `klyro install` schedules. */
interface JobDef extends Pick<JobSpec, "name" | "intervalSeconds" | "priority"> {
  readonly args: readonly string[];
  /** The setting that says at which ticks it acts, for a job that ticks more often than it acts. */
  readonly setting?: string;
  /** Variables of its own, beside those every job gets. */
  readonly env?: Readonly<Record<string, string>>;
}

/** Scheduled jobs, with how often they run (SPEC "Components"); one without an interval is kept running. */
export const JOBS: readonly JobDef[] = [
  // Each tick runs only when one is due (runner.intervalMinutes).
  { name: "runner", args: ["runner", "--scheduled"], intervalSeconds: RUNNER_TICK_MINUTES * 60, setting: "runner.intervalMinutes" },
  { name: "clerk", args: ["clerk"], intervalSeconds: CLERK_TICK_MINUTES * 60 },
  { name: "inbox", args: ["inbox", "serve"], priority: "interactive" },
  // Each step does its work only once a day (the scorecard once a week).
  { name: "daily", args: ["daily"], intervalSeconds: 60 * 60 },
  // Each tick acts only when updates.auto is on and a check is due (updates.intervalMinutes).
  { name: "autoupdate", args: ["update", "--scheduled"], intervalSeconds: AUTO_TICK_MINUTES * 60 },
];

/**
 * The egress proxy of the sessions, beside `JOBS`: it is installed only while
 * `sessions.network.egressProxy` is on or a session still uses it. Each name a
 * session's command asks for takes a thread to look up, so it gets more than
 * Node's four: hung lookups of one session must not hold up the others.
 */
export const EGRESS_JOB: JobDef = { name: "egress", args: ["egress", "serve"], env: { UV_THREADPOOL_SIZE: "64" } };

/** The jobs that should be scheduled with this setting. */
export function wantedJobs(egressProxy: boolean): readonly JobDef[] {
  return egressProxy ? [...JOBS, EGRESS_JOB] : JOBS;
}

/** Whether every job the config asks for is installed; a config that cannot be read asks for `JOBS`. */
export async function allJobsInstalled(scheduler: Pick<Scheduler, "status">, configFile: string): Promise<boolean> {
  const statuses = await Promise.all(wantedJobs((await egressProxyOn(configFile)) ?? false).map((job) => scheduler.status(job.name)));
  return statuses.every((status) => status.installed);
}

/** `sessions.network.egressProxy`, or undefined when the config cannot be read. */
function egressProxyOn(configFile: string): Promise<boolean | undefined> {
  return loadConfig(configFile).then(
    ({ config }) => config.sessions.network.egressProxy,
    () => undefined,
  );
}

/** Variables a job needs from the shell that installs it; nothing secret. */
const PASSED_ON = ["PATH", "KLYRO_CONFIG_DIR", "KLYRO_STATE_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "LANG", "CODEX_HOME"] as const;

/**
 * The job specs `klyro install` writes. Scheduled jobs start with a bare
 * PATH, so the installing shell's PATH goes with them: that is where gh,
 * git, tmux and claude were found. The GitHub token never does: each run
 * asks `gh auth token`.
 */
export function jobSpecs(deps: Pick<InstallDeps, "env" | "node" | "bin">): JobSpec[] {
  const env = jobEnv(deps.env);
  return JOBS.map((job) => jobSpec(deps, env, job));
}

function jobEnv(from: Env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of PASSED_ON) {
    const value = from[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  return env;
}

function jobSpec(deps: Pick<InstallDeps, "node" | "bin">, env: Record<string, string>, job: JobDef): JobSpec {
  return {
    name: job.name,
    program: [deps.node, deps.bin, ...job.args],
    ...(job.intervalSeconds !== undefined ? { intervalSeconds: job.intervalSeconds } : {}),
    ...(job.priority !== undefined ? { priority: job.priority } : {}),
    env: { ...env, ...job.env },
  };
}

/** Whether any session has an egress file. One that cannot be looked at counts as there, so that no session loses its network over it. */
async function egressInUse(stateDir: string): Promise<boolean> {
  try {
    for (const entry of await readdir(join(stateDir, "sessions"), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const there = await lstat(egressFile(stateDir, entry.name)).then(
        () => true,
        (error: unknown) => !isNotFound(error),
      );
      if (there) return true;
    }
    return false;
  } catch (error) {
    return !isNotFound(error);
  }
}

/** Removes the egress job, and says so; nothing for one that is not there. */
async function removeEgressJob(scheduler: Scheduler): Promise<string[]> {
  const { installed, loaded } = await scheduler.status(EGRESS_JOB.name);
  if (!installed && !loaded) return [];
  await scheduler.uninstall(EGRESS_JOB.name);
  return [`removed ${EGRESS_JOB.name}`];
}

/** systemd stops a user's services at logout unless lingering is on. */
export const LINGER_HINT =
  "warning: these jobs stop when you log out. Run `loginctl enable-linger $USER` (it may ask for a password) so they keep running, and after a reboot.";

export async function installJobs(deps: InstallDeps): Promise<string[]> {
  const scheduler = deps.scheduler();
  const lines: string[] = [];
  const env = jobEnv(deps.env);
  // Sessions that already run are guarded by it too, before the first job starts one.
  await recordCredentialFiles(deps.paths.stateDir, deps.env);
  const install = async (job: JobDef) => {
    await scheduler.install(jobSpec(deps, env, job));
    lines.push(
      `installed ${job.name}: ${job.intervalSeconds !== undefined ? `every ${job.intervalSeconds / 60} minutes${job.setting !== undefined ? `, runs when ${job.setting} is up` : ""}` : "kept running"} (${scheduler.kind})`,
    );
  };
  for (const job of JOBS) await install(job);
  const egressProxy = await egressProxyOn(deps.paths.configFile);
  if (egressProxy === undefined) {
    lines.push(`left ${EGRESS_JOB.name} as it is: the config cannot be read, so \`klyro install\` cannot tell whether sessions.network.egressProxy is on; \`klyro doctor\` says what is wrong with it`);
  } else if (egressProxy) {
    await install(EGRESS_JOB);
  } else if (await egressInUse(deps.paths.stateDir)) {
    await install(EGRESS_JOB);
    lines.push(`sessions.network.egressProxy is off, but sessions still use ${EGRESS_JOB.name}; \`klyro install\` removes it once they have ended`);
  } else {
    lines.push(...(await removeEgressJob(scheduler)));
  }
  lines.push(`logs in ${deps.paths.logsDir}`);
  if (scheduler.survivesLogout !== undefined && !(await scheduler.survivesLogout())) lines.push(LINGER_HINT);
  return lines;
}

export async function uninstallJobs(deps: InstallDeps): Promise<string[]> {
  const scheduler = deps.scheduler();
  const lines: string[] = [];
  for (const job of JOBS) {
    await scheduler.uninstall(job.name);
    lines.push(`removed ${job.name}`);
  }
  lines.push(...(await removeEgressJob(scheduler)));
  return lines;
}
