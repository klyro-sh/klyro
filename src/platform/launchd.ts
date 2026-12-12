import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type Clock, systemClock } from "../clock.js";
import type { Runner } from "../exec.js";
import { ensurePrivateDir, writeFileAtomic } from "../fsutil.js";
import { exists, validateJob } from "./common.js";
import { assertJobName, type JobSpec, type JobStatus, type Scheduler } from "./types.js";

export const LABEL_PREFIX = "dev.klyro.";

/** How long a stopped job may take to leave launchd, which kills one that ignores its stop signal after 5 seconds. */
const UNLOAD_TIMEOUT_MS = 15_000;
const UNLOAD_POLL_MS = 200;
/** bootstrap's "Input/output error", which it gives while launchd is still busy with the stop; only that is tried again. */
const BOOTSTRAP_BUSY = 5;
const BOOTSTRAP_TRIES = 5;
const BOOTSTRAP_RETRY_MS = 1_000;

export interface LaunchdOptions {
  readonly run: Runner;
  /** Usually ~/Library/LaunchAgents. */
  readonly agentsDir: string;
  /** Where each job's stdout and stderr go. */
  readonly logsDir: string;
  readonly uid: number;
  readonly clock?: Pick<Clock, "now" | "sleep">;
}

export function labelFor(name: string): string {
  assertJobName(name);
  return `${LABEL_PREFIX}${name}`;
}

/** Renders a launchd property list for a job. */
export function renderPlist(job: JobSpec, logsDir: string): string {
  const label = labelFor(job.name);
  validateJob(job, "plist");
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    key("Label", str(label)),
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...job.program.map((arg) => `    ${str(arg)}`),
    `  </array>`,
  ];
  if (job.intervalSeconds !== undefined) {
    lines.push(key("StartInterval", `<integer>${job.intervalSeconds}</integer>`), key("RunAtLoad", "<true/>"));
  } else {
    lines.push(key("KeepAlive", "<true/>"), key("RunAtLoad", "<true/>"));
  }
  if (job.workingDir !== undefined) lines.push(key("WorkingDirectory", str(job.workingDir)));
  if (job.env !== undefined && Object.keys(job.env).length > 0) {
    lines.push(`  <key>EnvironmentVariables</key>`, `  <dict>`);
    for (const [name, value] of Object.entries(job.env)) {
      lines.push(`    <key>${escapeXml(name)}</key>`, `    ${str(value)}`);
    }
    lines.push(`  </dict>`);
  }
  lines.push(
    key("StandardOutPath", str(join(logsDir, `${job.name}.out.log`))),
    key("StandardErrorPath", str(join(logsDir, `${job.name}.err.log`))),
    // Never Background: on a busy Mac it starves the job and all it starts, a tmux server and its sessions included,
    // and a command that takes milliseconds takes seconds. The job kept running serves the owner's page.
    key("ProcessType", str(job.intervalSeconds === undefined ? "Interactive" : "Standard")),
    `</dict>`,
    `</plist>`,
    ``,
  );
  return lines.join("\n");
}

export function createLaunchdScheduler(options: LaunchdOptions): Scheduler {
  const domain = `gui/${options.uid}`;
  const clock = options.clock ?? systemClock;

  /** bootout returns before a running job has stopped, and bootstrap fails (5, "Input/output error") until it has. */
  async function unload(target: string): Promise<void> {
    if ((await options.run("launchctl", ["bootout", target])).code === 3) return; // 3: not loaded
    const until = clock.now() + UNLOAD_TIMEOUT_MS;
    while ((await options.run("launchctl", ["print", target])).code === 0 && clock.now() < until) await clock.sleep(UNLOAD_POLL_MS);
  }

  const plistPath = (name: string) => join(options.agentsDir, `${labelFor(name)}.plist`);

  return {
    kind: "launchd",

    async install(job) {
      const path = plistPath(job.name);
      const plist = renderPlist(job, options.logsDir);
      // launchd does not create the log directory; without it the job cannot start.
      await ensurePrivateDir(options.logsDir);
      // Agent plists are read by launchd as the user; 0644 is launchd's norm.
      await writeFileAtomic(path, plist, 0o644);
      // Reload so a changed plist takes effect.
      await unload(`${domain}/${labelFor(job.name)}`);
      let result = await options.run("launchctl", ["bootstrap", domain, path]);
      for (let tries = 1; result.code === BOOTSTRAP_BUSY && tries < BOOTSTRAP_TRIES; tries++) {
        await clock.sleep(BOOTSTRAP_RETRY_MS);
        result = await options.run("launchctl", ["bootstrap", domain, path]);
      }
      if (result.code !== 0) {
        throw new Error(`launchctl bootstrap ${labelFor(job.name)} failed (${result.code}): ${result.stderr.trim().split("\n")[0]}`);
      }
    },

    async uninstall(name) {
      await options.run("launchctl", ["bootout", `${domain}/${labelFor(name)}`]);
      await rm(plistPath(name), { force: true });
    },

    async status(name) {
      const installed = await exists(plistPath(name));
      const result = await options.run("launchctl", ["print", `${domain}/${labelFor(name)}`]);
      return parseLaunchctlPrint(name, installed, result.code === 0 ? result.stdout : undefined);
    },
  };
}

/** Reads `launchctl print` output; `output` is undefined when the job is not loaded. */
export function parseLaunchctlPrint(name: string, installed: boolean, output: string | undefined): JobStatus {
  if (output === undefined) return { name, installed, loaded: false, running: false };
  const state = /^\s*state = (\S+)/m.exec(output)?.[1];
  const exit = /^\s*last exit code = (-?\d+)/m.exec(output)?.[1];
  return {
    name,
    installed,
    loaded: true,
    running: state === "running",
    ...(exit !== undefined ? { lastExitCode: Number(exit) } : {}),
  };
}

function key(name: string, value: string): string {
  return `  <key>${name}</key>\n  ${value}`;
}

function str(value: string): string {
  return `<string>${escapeXml(value)}</string>`;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
