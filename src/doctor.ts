import { randomBytes } from "node:crypto";
import { readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ConfigError, loadConfig } from "./config.js";
import type { Runner } from "./exec.js";
import { ensurePrivateDir, writeFileAtomic } from "./fsutil.js";
import { type BranchProtection, bypassGaps, readBranchProtection, ruleGaps } from "./github/protection.js";
import { SearchCache } from "./github/search-cache.js";
import { type SandboxSupport, sandboxReadiness } from "./sessions/sandbox.js";
import type { TrackJson } from "./github/ref-json.js";
import { githubParts } from "./github/refs.js";
import { TrackRegistry } from "./tracks/registry.js";
import { trackKey } from "./tracks/service.js";
import { createGitHubClient, fetchViewer, type GitHubClientOptions } from "./github/client.js";
import { resolveToken, TokenTimeoutError } from "./github/token.js";
import type { Env, KlyroPaths } from "./paths.js";
import { JOBS } from "./install.js";
import { detectPlatform } from "./platform/index.js";
import { newestSnapshot, SNAPSHOT_STALE_MS, SnapshotError, snapshotDir } from "./snapshot.js";
import { entryExecutable, readBuildStamp, short } from "./update.js";
import { AUTO_SKIP_THRESHOLD } from "./web/shared.js";
import { readAutoState, redactUrl } from "./autoupdate.js";
import { FrictionLog } from "./friction.js";
import { systemClock } from "./clock.js";
import { INSTALL_COMMANDS, SCANNERS, VERSION_ARGS } from "./quality/scan.js";
import { DockerJanitor } from "./janitor/docker.js";
import { formatBytes, readJanitorState } from "./janitor/janitor.js";
import { readRestoreFile } from "./sessions/restore.js";
import { safeText } from "./text.js";
import { ClerkStateStore } from "./pipeline/state.js";
import { screenLines } from "./sessions/screen-redact.js";
import { Tmux } from "./sessions/tmux.js";
import { claudeProjectsDir, readResumedAt, readTriageRuns, TRIAGE_SESSION, triagePause } from "./triage-cost.js";
import { backendUrl, checkServe, ServeRecordStore } from "./remote/serve.js";
import { Tailscale } from "./remote/tailscale.js";
import { RemoteKeyStore } from "./decisions/remote-keys.js";
import { actionFix, type CheckFix, configCommand } from "./web/shared-admin.js";

export type CheckStatus = "ok" | "warn" | "fail";

export interface CheckResult {
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
  /** How to fix it: a Health page button, a page, or a command only the OS can run (see CheckFix). */
  readonly fixes?: readonly CheckFix[];
}

export interface DoctorDeps {
  readonly env: Env;
  readonly paths: KlyroPaths;
  readonly run: Runner;
  readonly platform: NodeJS.Platform;
  readonly nodeVersion: string;
  /** Home directory, where launchd agents and systemd user units live; tests pass a temporary one. */
  readonly home?: string;
  /** Now, in epoch ms; tests pass a fixed time. */
  readonly now?: number;
  /** The clone Klyro runs from; with it, doctor checks the clone and its build are current. */
  readonly root?: string;
  /** Lets tests reach a fake GitHub. */
  readonly github?: Pick<GitHubClientOptions, "fetch" | "throttle">;
  /** A session's screen, or undefined when it cannot be read; by default read from tmux. */
  readonly readScreen?: (session: string) => Promise<string | undefined>;
}

const MIN_NODE: readonly [number, number] = [26, 0];

/** The web terminal's tmux control mode needs this (command flags in %begin, `refresh-client -C WxH`). */
const MIN_TMUX: readonly [number, number] = [3, 2];

/** True for a `tmux -V` line older than MIN_TMUX; a version it cannot read (`tmux master`, `next-3.6`) passes. */
export function tmuxTooOld(versionLine: string): boolean {
  const m = /^tmux (\d+)\.(\d+)/.exec(versionLine.trim());
  if (m === null) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major < MIN_TMUX[0] || (major === MIN_TMUX[0] && minor < MIN_TMUX[1]);
}

/** Tools Klyro runs, with the argument that makes each print its version. */
const TOOLS: ReadonlyArray<readonly [string, string, string]> = [
  ["git", "--version", "needed for worktrees"],
  ["gh", "--version", "needed for GitHub sign-in"],
  ["tmux", "-V", "runs manager and worker sessions"],
  ["claude", "--version", "the Claude Code CLI"],
];

/** Runs every setup check. Never throws: a check that errors reports `fail`. */
export async function runDoctor(deps: DoctorDeps): Promise<CheckResult[]> {
  const checks: Array<Promise<CheckResult>> = [
    guard("node", async () => checkNode(deps.nodeVersion)),
    guard("platform", async () => {
      const platform = detectPlatform({ platform: deps.platform, run: deps.run, paths: deps.paths, env: deps.env });
      return { status: "ok", detail: `${platform.name}, jobs via ${platform.scheduler.kind}` };
    }),
    ...TOOLS.map(([tool, flag, why]) =>
      guard(tool, async () => {
        const result = await deps.run(tool, [flag], { timeoutMs: 15_000 });
        if (result.code !== 0) return { status: "fail", detail: `not found or not working (${why})` };
        const detail = firstLine(result.stdout || result.stderr);
        if (tool === "tmux" && tmuxTooOld(detail)) return { status: "warn", detail: `${detail}: the Sessions page's terminal needs tmux ${MIN_TMUX.join(".")} or newer` };
        return { status: "ok", detail };
      }),
    ),
    guard("config", async () => {
      try {
        const loaded = await loadConfig(deps.paths.configFile);
        return loaded.exists
          ? { status: "ok", detail: deps.paths.configFile }
          : { status: "ok", detail: `no ${deps.paths.configFile} yet; defaults in use` };
      } catch (error) {
        if (error instanceof ConfigError) return { status: "fail", detail: error.message };
        throw error;
      }
    }),
    guard("state dir", async () => {
      await ensurePrivateDir(deps.paths.stateDir);
      const probe = join(deps.paths.stateDir, `.doctor-${randomBytes(4).toString("hex")}`);
      await writeFile(probe, "ok");
      await rm(probe, { force: true });
      return { status: "ok", detail: `${deps.paths.stateDir} is writable` };
    }),
    guard("jobs", async () => {
      const { scheduler } = detectPlatform({
        platform: deps.platform,
        run: deps.run,
        paths: deps.paths,
        env: deps.env,
        ...(deps.home !== undefined ? { home: deps.home } : {}),
      });
      const statuses = await Promise.all(JOBS.map((job) => scheduler.status(job.name)));
      const missing = statuses.filter((s) => !s.installed || !s.loaded).map((s) => s.name);
      const failing = statuses.filter((s) => s.lastExitCode !== undefined && s.lastExitCode !== 0);
      const warnings: string[] = [];
      const fixes: CheckFix[] = [];
      if (missing.length > 0) {
        warnings.push(`${missing.join(", ")} not scheduled`);
        fixes.push(actionFix("install"));
      } else if (failing.length > 0) {
        warnings.push(failing.map((s) => `${s.name} last exited ${s.lastExitCode}`).join(", ") + `; see ${deps.paths.logsDir}`);
      }
      if (scheduler.survivesLogout !== undefined && !(await scheduler.survivesLogout())) {
        // The command itself is the fix below, so the detail does not repeat it.
        warnings.push("these jobs stop when you log out, and after a reboot");
        fixes.push({ kind: "command", command: "loginctl enable-linger $USER", why: "systemd's own setting for your user; it may ask for your password, so only you can run it" });
      }
      if (warnings.length > 0) return { status: "warn", detail: warnings.join("; "), ...(fixes.length > 0 ? { fixes } : {}) };
      return { status: "ok", detail: `${statuses.map((s) => s.name).join(", ")} scheduled` };
    }),
    guard("scanners", () => checkScanners(deps)),
    guard("snapshots", () => checkSnapshots(deps)),
    ...(deps.root !== undefined
      ? [guard("klyro", () => checkFreshness(deps, deps.root as string)), guard("klyro command", () => checkEntry(deps.root as string))]
      : []),
    guard("auto update", () => checkAutoUpdate(deps)),
    guard("triage", () => checkTriage(deps)),
    guard("sandbox", () => checkSandbox(deps)),
    guard("disk", () => checkDisk(deps)),
    guard("sessions", () => checkRestore(deps)),
    guard("stalls", () => checkStalls(deps)),
    guard("remote", () => checkRemote(deps)),
    checkGitHub(deps),
    guard("branch protection", () => checkBranchProtection(deps)),
  ];
  return Promise.all(checks);
}

/**
 * Remote access (SPEC "Remote access"): with it on, Klyro's route must be in
 * tailscale serve as setup added it, pointing at Klyro, with funnel off.
 * Nothing runs while remote access is off.
 */
async function checkRemote(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  let remote;
  try {
    remote = (await loadConfig(deps.paths.configFile)).config.remote;
  } catch {
    return { status: "ok", detail: "see the config check" };
  }
  if (!remote.enabled || remote.login === null) return { status: "ok", detail: "off" };
  const record = await new ServeRecordStore(join(deps.paths.stateDir, "remote-serve.json")).read();
  const tailscale = new Tailscale(deps.run);
  let health;
  try {
    const [self, status] = await Promise.all([tailscale.self(), tailscale.serveStatus()]);
    health = checkServe(status, record, self.dnsName, backendUrl(remote.port));
  } catch (error) {
    return { status: "warn", detail: `remote access is on, but Tailscale could not be read: ${(error as Error).message}` };
  }
  // Every remote key can sign, so the owner sees how many there are.
  const keys = await new RemoteKeyStore(join(deps.paths.stateDir, "remote-keys.json"), systemClock).list().catch(() => []);
  const signers = keys.length === 0 ? "no remote passkeys" : `remote passkeys: ${keys.map((k) => k.label).join(", ")}`;
  const full = remote.full ? "full portal on" : "full portal off";
  return health.ok
    ? { status: "ok", detail: `on for ${remote.login}: ${health.detail}; ${signers}; ${full}` }
    : { status: "warn", detail: `${health.detail}; ${signers}; ${full}`, fixes: [{ kind: "page", page: "/settings", section: "access", label: "Set up remote access again in Settings", command: "klyro remote setup" }] };
}

/**
 * The quality gate's scanners (SPEC "Quality gate"). A missing one is a
 * warning: a required one keeps klyro/security from passing, the others are
 * written down as a gap.
 */
async function checkScanners(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  let required: readonly string[] = ["gitleaks"];
  try {
    required = (await loadConfig(deps.paths.configFile)).config.qualityGate.requiredScanners;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
  }
  const probes = await Promise.all(SCANNERS.map(async (tool) => ({ tool, found: (await deps.run(tool, VERSION_ARGS[tool], { timeoutMs: 15_000 })).code !== 127 })));
  const missing = probes.filter((p) => !p.found);
  if (missing.length === 0) return { status: "ok", detail: `${SCANNERS.join(", ")} installed` };
  const lines = missing.map((p) => `${p.tool} (${required.includes(p.tool) ? "required: klyro/security cannot pass without it" : "optional"})`);
  // One runnable command per tool; another way to install it goes in the why, so `fixText` never joins alternatives with "and".
  const fixes: CheckFix[] = missing.map((p) => {
    const [command = "", ...others] = INSTALL_COMMANDS[p.tool];
    const or = others.length > 0 ? ` (or ${others.map((c) => `\`${c}\``).join(", ")})` : "";
    return { kind: "command", command, why: `installs a program on your machine with your package manager, which Klyro does not run for you${or}` };
  });
  return { status: "warn", detail: `not installed: ${lines.join(", ")}`, fixes };
}

/** Warns when the newest daily snapshot is over 2 days old, or none exists on an install older than that. */
async function checkSnapshots(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  let config;
  try {
    config = (await loadConfig(deps.paths.configFile)).config;
  } catch (error) {
    // The config check reports the error itself.
    if (error instanceof ConfigError) return { status: "warn", detail: "not checked: the config cannot be read" };
    throw error;
  }
  let dir: string;
  try {
    dir = await snapshotDir({ paths: deps.paths, config, ...(deps.home !== undefined ? { home: deps.home } : {}) });
  } catch (error) {
    if (error instanceof SnapshotError) return { status: "fail", detail: error.message };
    throw error;
  }
  const now = deps.now ?? Date.now();
  const newest = await newestSnapshot(dir);
  if (newest === undefined) {
    const born = await stat(deps.paths.stateDir).then((s) => s.birthtimeMs || s.mtimeMs, () => now);
    return now - born > SNAPSHOT_STALE_MS
      ? { status: "warn", detail: `no snapshot in ${dir}; take one and check the daily job`, fixes: [actionFix("snapshot")] }
      : { status: "ok", detail: `none yet in ${dir}; the daily job writes the first` };
  }
  const age = now - newest.mtimeMs;
  if (age > SNAPSHOT_STALE_MS) {
    return { status: "warn", detail: `the newest, ${newest.name}, is ${Math.floor(age / (24 * 60 * 60_000))} days old; check the daily job's log`, fixes: [actionFix("snapshot")] };
  }
  return { status: "ok", detail: `${newest.name} in ${dir}` };
}

/** Warns when the clone is behind the branch it tracks, or dist/ was built from another commit. */
async function checkFreshness(deps: DoctorDeps, root: string): Promise<Omit<CheckResult, "name">> {
  // Never stop at a password, passphrase or host-key prompt: doctor runs unattended too.
  const env = { ...deps.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };
  const git = (...args: string[]) => deps.run("git", ["-C", root, ...args], { timeoutMs: 20_000, env });
  const top = await git("rev-parse", "--show-toplevel");
  const isClone =
    top.code === 0 && (await realpath(top.stdout.trim()).catch(() => "")) === (await realpath(root).catch(() => root));
  if (!isClone) return { status: "ok", detail: `${root} is not a git checkout; not checked` };
  const commit = (await git("rev-parse", "HEAD")).stdout.trim();
  const warnings: string[] = [];
  const upstream = await git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}");
  let tracking = "";
  if (upstream.code === 0) {
    const name = upstream.stdout.trim();
    const fetched = await git("fetch", "--quiet");
    const behind = await git("rev-list", "--count", "HEAD..@{u}");
    const count = Number(behind.stdout.trim());
    const stale = fetched.code === 0 ? "" : " as last fetched (could not fetch it now)";
    if (behind.code === 0 && count > 0) warnings.push(`${count} ${count === 1 ? "commit" : "commits"} behind ${name}${stale}`);
    tracking = `, tracking ${name}${fetched.code === 0 ? "" : " (could not fetch it)"}`;
  }
  const stamp = await readBuildStamp(root);
  if (stamp === undefined) warnings.push("dist/ has no build stamp");
  else if (stamp.commit !== commit) warnings.push(`dist/ was built from ${short(stamp.commit)} but the checkout is at ${short(commit)}`);
  if (warnings.length > 0) return { status: "warn", detail: warnings.join("; "), fixes: [{ kind: "page", page: "/updates", label: "Update on the Updates page", command: "klyro update" }] };
  return { status: "ok", detail: `${short(commit)} in ${root}${tracking}${stamp?.dirty === true ? ", built with local changes" : ""}` };
}

/**
 * Warns when dist/bin.js lost its execute bit: `npm link` points the owner's
 * `klyro` command at it, which then fails with "permission denied".
 */
async function checkEntry(root: string): Promise<Omit<CheckResult, "name">> {
  const entry = join(root, "dist", "bin.js");
  const executable = await entryExecutable(entry);
  if (executable === undefined) return { status: "ok", detail: `no ${entry}; not checked` };
  if (executable) return { status: "ok", detail: `${entry} is executable` };
  return {
    status: "warn",
    detail: `${entry} is not executable, so the linked \`klyro\` command fails with "permission denied"`,
    fixes: [
      {
        kind: "command",
        command: `chmod +x '${entry.replaceAll("'", `'\\''`)}'`,
        why: "makes the linked klyro command run again; builds and updates set it themselves from now on",
      },
    ],
  };
}

/** Auto update (SPEC "Updating"): warns on a commit whose update failed, or on repeated skips. */
export async function checkAutoUpdate(deps: Pick<DoctorDeps, "paths">): Promise<Omit<CheckResult, "name">> {
  let config;
  try {
    config = (await loadConfig(deps.paths.configFile)).config;
  } catch (error) {
    if (error instanceof ConfigError) return { status: "warn", detail: "not checked: the config cannot be read" };
    throw error;
  }
  const { auto, intervalMinutes } = config.updates;
  if (!auto) return { status: "ok", detail: "off" };
  const state = await readAutoState(deps.paths.stateDir);
  const fixes: CheckFix[] = [{ kind: "page", page: "/updates", label: "Update on the Updates page", command: "klyro update" }];
  if (state.failed !== undefined) {
    return {
      status: "warn",
      detail: `the update to ${short(state.failed.commit)} failed: ${redactUrl(state.failed.message)}; auto update waits for a newer commit or \`klyro update\``,
      fixes,
    };
  }
  if (state.skips >= AUTO_SKIP_THRESHOLD) {
    return { status: "warn", detail: `skipped the last ${state.skips} checks: ${redactUrl(state.skipReason ?? state.last?.message ?? "")}`, fixes };
  }
  const checked = state.lastCheckAt !== undefined ? `last checked ${state.lastCheckAt}` : "not checked yet";
  return { status: "ok", detail: `on, every ${intervalMinutes} minutes; ${checked}` };
}

/** Warns when the triage's stop rule has paused it. */
async function checkTriage(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  let config;
  try {
    config = (await loadConfig(deps.paths.configFile)).config;
  } catch (error) {
    if (error instanceof ConfigError) return { status: "warn", detail: "not checked: the config cannot be read" };
    throw error;
  }
  if (!config.selfImprovement.enabled) return { status: "ok", detail: "off (selfImprovement.enabled)" };
  const runs = await readTriageRuns({
    stateDir: deps.paths.stateDir,
    friction: await new FrictionLog({ stateDir: deps.paths.stateDir, clock: systemClock }).read(),
    projectsDir: claudeProjectsDir(deps.env, deps.home),
    usage: false,
  });
  const inFlight = (await deps.run("tmux", ["has-session", "-t", `=${TRIAGE_SESSION}`], { timeoutMs: 10_000 })).code === 0;
  const state = triagePause(runs, config.selfImprovement.triageStopAfter, await readResumedAt(deps.paths.stateDir), inFlight);
  if (state.paused) {
    return { status: "warn", detail: `paused: the last ${state.idleRuns} runs fixed nothing and opened no PR or issue`, fixes: [actionFix("triage-resume")] };
  }
  return { status: "ok", detail: runs.length === 0 ? "no runs yet" : `${runs.length} run${runs.length === 1 ? "" : "s"} recorded` };
}

async function checkGitHub(deps: DoctorDeps): Promise<CheckResult> {
  let token;
  try {
    token = await resolveToken(deps.env, deps.run);
  } catch (error) {
    // Says nothing about the sign-in, so it must not send the owner to sign in again.
    if (error instanceof TokenTimeoutError) {
      return { name: "github", status: "warn", detail: `not checked: ${error.message}. The machine may be busy; run the checks again` };
    }
    return {
      name: "github",
      status: "fail",
      detail: (error as Error).message,
      fixes: [{ kind: "command", command: "gh auth login", why: "signs you in to GitHub in a browser; only you can do that" }],
    };
  }
  return guard("github", async () => {
    const client = createGitHubClient({
      token: token.token,
      ...deps.github,
      maxRetryAfterSeconds: 0,
      onWarn: () => {},
    });
    const viewer = await fetchViewer(client);
    const { remaining, limit, resetAt } = viewer.rateLimit;
    const low = remaining < limit * 0.1;
    return {
      status: low ? "warn" : "ok",
      detail: `signed in as ${viewer.login} (token from ${token.source}); ${remaining}/${limit} API points left${low ? `, resets ${resetAt}` : ""}`,
    };
  });
}

/** Whether workers get Claude Code's Bash sandbox here, and a Claude Code new enough for Klyro's settings. */
async function checkSandbox(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  let config;
  try {
    config = (await loadConfig(deps.paths.configFile)).config;
  } catch (error) {
    if (error instanceof ConfigError) return { status: "warn", detail: "not checked: the config cannot be read" };
    throw error;
  }
  const options = config.sessions.sandbox;
  if (!options.enabled) return { status: "warn", detail: "off (sessions.sandbox.enabled): workers run without deny rules or the Bash sandbox" };
  const support = await cachedReadiness(deps, config.sessions.claude);
  if (!support.ok) {
    return options.whenUnavailable === "refuse"
      ? { status: "fail", detail: `${support.detail}; no worker starts until it is fixed (or set sessions.sandbox.whenUnavailable to "guard-only")` }
      : { status: "warn", detail: `${support.detail}; workers run with the guard and deny rules only (sessions.sandbox.whenUnavailable is "guard-only")` };
  }
  return { status: "ok", detail: support.detail };
}

/**
 * Klyro's worktrees on disk as the janitor's last sweep measured them (no
 * walk of the folders here), the worktrees it kept, and whether Docker
 * answers. Warns when kept worktrees take more than janitor.warnGb.
 */
async function checkDisk(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  let janitor;
  try {
    janitor = (await loadConfig(deps.paths.configFile)).config.janitor;
  } catch (error) {
    if (error instanceof ConfigError) return { status: "warn", detail: "not checked: the config cannot be read" };
    throw error;
  }
  const docker = (await new DockerJanitor(deps.run, []).probe()).detail;
  if (!janitor.enabled) return { status: "ok", detail: `the janitor is off (janitor.enabled), so leftovers are not cleaned; ${docker}` };
  const state = await readJanitorState(deps.paths.stateDir);
  if (state.lastRun === undefined) return { status: "ok", detail: `no sweep yet (the clerk runs one); ${docker}`, fixes: [actionFix("janitor-dry-run")] };
  if (state.tracks !== undefined) return { status: "warn", detail: `the last sweep skipped worktrees and Docker: ${state.tracks}` };
  // A worktree whose worker waits to be restored is kept like a live one, not for work missing on GitHub.
  const work = state.kept.filter((k) => k.waiting !== true);
  const waiting = state.kept.length - work.length;
  const keptBytes = work.reduce((sum, k) => sum + (k.bytes ?? 0), 0);
  const swept = `${state.worktrees.count} worktrees, those not in use ${formatBytes(state.worktrees.bytes)} as of ${new Date(state.lastRun).toISOString()}; last sweep freed ${formatBytes(state.last.bytes)}; ${docker}`;
  const waitingText = waiting > 0 ? `; ${waiting} waiting to be restored` : "";
  if (work.length > 0 && keptBytes >= janitor.warnGb * 1e9) {
    return {
      status: "warn",
      detail: `${work.length} leftover worktree${work.length === 1 ? "" : "s"} with work not on GitHub hold ${formatBytes(keptBytes)} (over janitor.warnGb). ${swept}${waitingText}`,
      fixes: [actionFix("janitor-status", "List the kept worktrees")],
    };
  }
  return { status: "ok", detail: `${swept}${work.length > 0 ? `; ${work.length} kept with work not on GitHub (${formatBytes(keptBytes)})` : ""}${waitingText}` };
}

/** Restore failures shown at most; the rest are counted. */
const RESTORE_ITEMS = 5;
/** A failure reason is cut to this many characters. */
const RESTORE_REASON_CHARS = 200;

/**
 * The sessions the last restore run could not start (SPEC.md "Restoring
 * sessions"), from `restore.json`; no tmux or GitHub call. Every text from
 * the file goes through `safeText`, and a broken file's content is never shown.
 */
async function checkRestore(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  let file;
  try {
    file = await readRestoreFile(deps.paths.stateDir);
  } catch {
    return { status: "warn", detail: "restore.json cannot be read; the next restore run writes it again" };
  }
  if (file === undefined) return { status: "ok", detail: "no restore run yet" };
  const at = safeText(file.at);
  if (file.failed.length === 0) return { status: "ok", detail: `nothing waits to be restored (last run ${at})` };
  const items = file.failed.slice(0, RESTORE_ITEMS).map((f) => {
    const safe = safeText(f.reason);
    const reason = safe.length > RESTORE_REASON_CHARS ? `${safe.slice(0, RESTORE_REASON_CHARS)}…` : safe;
    return f.session === undefined ? reason : `${safeText(f.session)} (${safeText(f.ref ?? "")}): ${reason}`;
  });
  const n = file.failed.length;
  const more = n > RESTORE_ITEMS ? `; and ${n - RESTORE_ITEMS} more (klyro session restore --dry-run lists them)` : "";
  return { status: "warn", detail: `the last restore (${at}) left ${n} failure${n === 1 ? "" : "s"}: ${items.join("; ")}${more}` };
}

/** Reads a session's screen through tmux, or undefined when it cannot be read. */
function tmuxScreenReader(deps: DoctorDeps): (session: string) => Promise<string | undefined> {
  const tmux = new Tmux(deps.run, systemClock, deps.env);
  return async (session) => {
    try {
      return await tmux.capture(session);
    } catch {
      return undefined;
    }
  };
}

/** The most stalled sessions the `stalls` check names. */
const STALL_ITEMS = 5;

/**
 * Sessions the clerk's stall watchdog found stalled with nothing it could name,
 * past its threshold (SPEC "Stall watchdog"). Their last lines are read now,
 * never stored: escaped, cut, with the input box and anything secret-looking hidden.
 */
async function checkStalls(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  const state = await new ClerkStateStore(join(deps.paths.stateDir, "clerk.json")).read();
  const now = deps.now ?? Date.now();
  const stalled = Object.values(state.watchdog).filter((e) => e.health !== undefined && e.session !== undefined);
  if (stalled.length === 0) return { status: "ok", detail: "no stalled sessions" };
  // Read live on each check, never cached: at most STALL_ITEMS captures, and only while a stall has no cause.
  const readScreen = deps.readScreen ?? tmuxScreenReader(deps);
  const items = await Promise.all(
    stalled.slice(0, STALL_ITEMS).map(async (e) => {
      const session = e.session ?? "";
      const minutes = Math.floor((now - e.since) / 60_000);
      const head = `${safeText(session)} (${safeText(e.ticket ?? e.track)}): ${e.health?.state ?? "idle"} with nothing Klyro can name for ${minutes} min`;
      const screen = await readScreen(session);
      return screen === undefined
        ? `${head}; its screen could not be read: klyro session peek ${safeText(session)}`
        : `${head}; last lines: ${screenLines(screen)}`;
    }),
  );
  const more = stalled.length > STALL_ITEMS ? `; and ${stalled.length - STALL_ITEMS} more` : "";
  return { status: "warn", detail: `${stalled.length} stalled session(s): ${items.join("; ")}${more}` };
}

/** The sandbox probe and `claude --version` are kept this long: doctor runs on every Now page load. */
export const SANDBOX_CACHE_MS = 60 * 60_000;

async function cachedReadiness(deps: DoctorDeps, claude: string): Promise<SandboxSupport> {
  const file = join(deps.paths.cacheDir, "sandbox.json");
  const now = deps.now ?? Date.now();
  const kept = await readFile(file, "utf8").then(
    (text) => JSON.parse(text) as { at: number; platform: string; claude: string; support: SandboxSupport },
    () => undefined,
  );
  if (kept !== undefined && kept.platform === deps.platform && kept.claude === claude && now - kept.at <= SANDBOX_CACHE_MS) return kept.support;
  const support = await sandboxReadiness(deps.platform, deps.run, claude);
  await ensurePrivateDir(deps.paths.cacheDir);
  await writeFileAtomic(file, JSON.stringify({ at: now, platform: deps.platform, claude, support }));
  return support;
}

/** Branch protection results are read again after this long; rules change rarely and doctor runs often. */
export const PROTECTION_CACHE_MS = 6 * 60 * 60_000;
const PROTECTION_RETRY_MS = 30 * 60_000;

interface ProtectionCache {
  readonly repos: Record<string, { readonly at: number; readonly result?: BranchProtection; readonly error?: string }>;
}

/**
 * Checks that the default branch of every repo a track works in requires a
 * PR, an approval and a status check. The repos are the tracks' own and those
 * of their tickets as last read (no extra GitHub call for them). Results are
 * kept for PROTECTION_CACHE_MS in the cache directory. A bypass the owner
 * accepted (`github.acceptedBypass`) is named but is no problem.
 */
async function checkBranchProtection(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  const repos = await trackRepos(deps);
  if (repos.length === 0) return { status: "ok", detail: "no tracks yet" };
  const now = deps.now ?? Date.now();
  const file = join(deps.paths.cacheDir, "branch-protection.json");
  const cache: ProtectionCache = await readFile(file, "utf8").then(
    (text) => JSON.parse(text) as ProtectionCache,
    () => ({ repos: {} }),
  );
  const stale = repos.filter((repo) => {
    const kept = cache.repos[repo];
    // A failed read is tried again sooner, but not on every Now page refresh.
    return kept === undefined || now - kept.at > (kept.error !== undefined ? PROTECTION_RETRY_MS : PROTECTION_CACHE_MS);
  });
  if (stale.length > 0) {
    let token;
    try {
      token = await resolveToken(deps.env, deps.run);
    } catch (error) {
      return { status: "warn", detail: `not checked: ${error instanceof TokenTimeoutError ? error.message : "no GitHub token"}` };
    }
    const client = createGitHubClient({ token: token.token, ...deps.github, maxRetryAfterSeconds: 0, onWarn: () => {} });
    for (const repo of stale) {
      const [owner = "", name = ""] = repo.split("/");
      try {
        cache.repos[repo] = { at: now, result: await readBranchProtection(client, owner, name) };
      } catch (error) {
        cache.repos[repo] = { at: now, error: (error as Error).message };
      }
    }
    await ensurePrivateDir(deps.paths.cacheDir);
    await writeFileAtomic(file, JSON.stringify(cache));
  }
  const accepted = await acceptedBypass(deps);
  const problems: string[] = [];
  const good: string[] = [];
  const keptBypasses: string[] = [];
  const bypassed: string[] = [];
  let rulesMissing = false;
  for (const repo of repos) {
    const kept = cache.repos[repo];
    if (kept?.result === undefined) {
      problems.push(`${repo}: could not read its protection (${kept?.error ?? "unknown"})`);
      continue;
    }
    const missing = ruleGaps(kept.result);
    const bypass = bypassGaps(kept.result);
    const accepts = accepted.some((r) => r.toLowerCase() === repo);
    if (missing.length > 0) rulesMissing = true;
    if (bypass.length > 0) (accepts ? keptBypasses : bypassed).push(repo);
    const gaps = accepts ? missing : [...missing, ...bypass];
    if (gaps.length > 0) {
      const unread = kept.result.classicUnreadable !== undefined ? ` (${kept.result.classicUnreadable}; rulesets only)` : "";
      problems.push(`${repo} ${kept.result.branch}: ${gaps.join(", ")}${unread}`);
    } else good.push(repo);
  }
  if (problems.length > 0) {
    const advice = [
      ...(rulesMissing ? ["Add a branch ruleset that requires a pull request with at least one approval and your CI checks"] : []),
      ...(bypassed.length > 0 ? ["Remove the bypass on GitHub, or keep it and stop this warning"] : []),
    ];
    const detail = [problems.join("; "), ...advice].join(". ");
    return { status: "warn", detail, ...(bypassed.length > 0 ? { fixes: [acceptBypassFix(accepted, bypassed)] } : {}) };
  }
  const bypassNote = keptBypasses.length > 0 ? `; bypass accepted for ${keptBypasses.join(", ")}` : "";
  return { status: "ok", detail: `${good.join(", ")}: default branch requires a PR, an approval and status checks${bypassNote}` };
}

/** Adds the repos to `github.acceptedBypass` as it is when the owner presses the button. */
function acceptBypassFix(accepted: readonly string[], repos: readonly string[]): CheckFix {
  const key = "github.acceptedBypass";
  const why = "records that you keep the bypass on purpose; nothing changes on GitHub, and a missing rule still warns";
  const command = configCommand(key, JSON.stringify([...accepted, ...repos]));
  return { kind: "setting", key, value: JSON.stringify(repos), add: true, label: "Keep the bypass", command, why };
}

/** `github.acceptedBypass`; none while the config cannot be read, which its own check reports. */
async function acceptedBypass(deps: DoctorDeps): Promise<readonly string[]> {
  try {
    return (await loadConfig(deps.paths.configFile)).config.github.acceptedBypass;
  } catch (error) {
    if (error instanceof ConfigError) return [];
    throw error;
  }
}

/** Every repo the registered tracks work in: each track's repo, and its tickets' repos from the last read kept. */
async function trackRepos(deps: DoctorDeps): Promise<string[]> {
  const entries = await new TrackRegistry(join(deps.paths.configDir, "tracks.json")).list();
  const cache = new SearchCache({ dir: join(deps.paths.cacheDir, "graphql"), clock: systemClock, spacingMs: 0 });
  const repos = new Set<string>();
  const add = (owner: string, repo: string) => repos.add(`${owner}/${repo}`.toLowerCase());
  for (const entry of entries) {
    const entryRef = githubParts(entry.ref);
    add(entryRef.owner, entryRef.repo);
    const track = await cache.peek<TrackJson>(trackKey(entry.ref)).catch(() => undefined);
    for (const ticket of track?.tickets ?? []) add(ticket.ref.owner, ticket.ref.repo);
  }
  return [...repos].sort();
}

function checkNode(version: string): Omit<CheckResult, "name"> {
  const match = /^v?(\d+)\.(\d+)/.exec(version);
  if (match === null) return { status: "warn", detail: `cannot read version "${version}"` };
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const ok = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  return ok
    ? { status: "ok", detail: version }
    : { status: "fail", detail: `${version}; Klyro needs ${MIN_NODE.join(".")} or newer` };
}

async function guard(name: string, check: () => Promise<Omit<CheckResult, "name">>): Promise<CheckResult> {
  try {
    return { name, ...(await check()) };
  } catch (error) {
    return { name, status: "fail", detail: (error as Error).message };
  }
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

export function formatReport(results: readonly CheckResult[]): string {
  const mark: Record<CheckStatus, string> = { ok: "ok  ", warn: "warn", fail: "FAIL" };
  const width = Math.max(...results.map((r) => r.name.length));
  return results.map((r) => `${mark[r.status]}  ${r.name.padEnd(width)}  ${r.detail}${fixText(r.fixes)}`).join("\n");
}

/** A check's fixes as the terminal shows them: the commands to run. */
export function fixText(fixes: readonly CheckFix[] | undefined): string {
  if (fixes === undefined || fixes.length === 0) return "";
  return `; run ${fixes.map((f) => `\`${f.command}\``).join(" and ")}`;
}
