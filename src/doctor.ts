import { randomBytes } from "node:crypto";
import { lstat, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ConfigError, GATE_NAMES, gateLooser, type GateName, GLOBAL_GATE_NAMES, type KlyroConfig, loadConfig, parseConfig, providersInUse, runtimeEntries, type RuntimeEntry, updatesFromBranch } from "./config.js";
import { formatTicketRef, type TrackerId, ticketRepoKey } from "./refs.js";
import { boundHelperRuntimes } from "./runtimes/catalog.js";
import { blindPickRuntime, type KnownRuntime, type RuntimeProbe, resolveRuntime, roleRuntime, runtimesInUse, runtimeVerdict } from "./runtimes/index.js";
import type { LocalModelSettings } from "./runtimes/codex/local-model.js";
import { probedRuntimeDeps, type ProbeDeps, probeRuntimes } from "./runtimes/probes.js";
import { missingTextWithHint, probeText, roleRefusals, unusedText } from "./runtimes/status.js";
import { checksSessions, judgedProbe, ownTooOldLeftOut, type SessionNeeds, sessionNeeds, sessionsSignedOutText, sessionsUnknownText, tooOldForSessions } from "./runtimes/session-needs.js";
import type { Runner } from "./exec.js";
import { ensurePrivateDir, writeFileAtomic } from "./fsutil.js";
import { repoAccess } from "./codehost/access.js";
import { type BranchProtection, SignInTimeoutError } from "./codehost/codehost.js";
import { createCodeHosts } from "./codehost/registry.js";
import { traitsFor } from "./tracker/traits.js";
import { createReadCache } from "./tracker/registry.js";
import { DEFAULT_WRITABLE, type SandboxSupport } from "./sessions/sandbox.js";
import type { TrackJson } from "./github/ref-json.js";
import { looserGates, trackRegistry } from "./tracks/registry.js";
import { trackKey } from "./tracks/service.js";
import { z } from "zod";
import { APP_KEY_FILE, appKeyProblem, type InstallationState, isAppCallError, readApp, readAppKey, readInstallation } from "./github/app.js";
import { type BudgetView, budgetTarget, GITHUB_BUDGET_CHECK, pruneBudget, readBudget } from "./github/budget.js";
import { ghSignIn, GitHubCodeHost, type GitHubConnection, obtainCredentials, type TokenAccess, tokenVariable } from "./github/codehost.js";
import { GH_LOGIN_COMMAND, GH_LOGIN_COMMAND_NO_VARIABLES } from "./github/sign-in.js";
import { rateLimitedUntil } from "./github/tracker.js";
import { linearSetup, mappedRepo } from "./linear/config.js";
import { checkLinear } from "./linear/doctor.js";
import { type Env, type KlyroPaths, passkeyFile, remoteKeysFile } from "./paths.js";
import { wantedJobs } from "./install.js";
import { detectPlatform } from "./platform/index.js";
import { newestSnapshot, SNAPSHOT_STALE_MS, SnapshotError, snapshotDir } from "./snapshot.js";
import { fetchReleaseTags, resolveUpdateTarget } from "./release.js";
import type { ReleaseDeps } from "./release-git.js";
import { releaseSentence } from "./release-text.js";
import { firstBlock, isClone, type StopCode, surveyClone } from "./update-survey.js";
import { CLONE_ROOT } from "./root.js";
import { entryExecutable, readBuildStamp, short } from "./update.js";
import { type LastVerify, lockDigest, readLastVerify } from "./verify.js";
import { AUTO_SKIP_THRESHOLD, type UpdateChannel } from "./web/shared.js";
import { newestSkipCounted, readAutoState } from "./autoupdate.js";
import { FrictionLog } from "./friction.js";
import { type Clock, systemClock } from "./clock.js";
import { INSTALL_COMMANDS, SCANNERS, VERSION_ARGS } from "./quality/scan.js";
import { DockerJanitor } from "./janitor/docker.js";
import { formatBytes, readJanitorState } from "./janitor/janitor.js";
import { readRestoreFile } from "./sessions/restore.js";
import { redactUrl, safeText } from "./text.js";
import { countingPhones, environmentStore, eventBus, secretStore, sessionRegistry } from "./context.js";
import { checkSecrets } from "./doctor-secrets.js";
import { checkEgressProxy, checkSecretStore } from "./doctor-store.js";
import { inSession } from "./owner-only.js";
import { PUSH_SECRETS, PUSH_SETUP } from "./push/credentials.js";
import type { PushPhone } from "./push/phones.js";
import type { SecretStore } from "./secret-store/store.js";
import { PUSH_PLATFORM_WORDS } from "./web/shared-push.js";
import { Tmux } from "./sessions/tmux.js";
import { localDate, localTime } from "./local-time.js";
import { FAILURES_IN_A_ROW, failingSteps, isFault, type JobFailure, type JobStep, TRIAGE_STEP, UNSETTLED_AFTER_DAYS, UNSETTLED_AFTER_MS } from "./job-failures.js";
import { HOLD_WORDS, readTriageHold } from "./triage-held.js";
import { DECIDED_WITHOUT_ASKING } from "./gates.js";
import { CLERK_SESSION } from "./pipeline/clerk.js";
import { ClerkStateStore, escalationsOf, healthStalls } from "./pipeline/state.js";
import { stallLine } from "./pipeline/watchdog.js";
import { readResumedAt, readTriageRuns, TRIAGE_SESSION, triagePause } from "./triage-cost.js";
import { backendUrl, checkServe, type ServeRecord, ServeRecordStore } from "./remote/serve.js";
import { Tailscale, type TailscaleSelf } from "./remote/tailscale.js";
import { judgeKeyExchange, type KeyExchange, probeKeyExchange } from "./remote/key-exchange.js";
import { PasskeyStore } from "./decisions/passkey.js";
import { RemoteKeyStore } from "./decisions/remote-keys.js";
import { IdentityStore } from "./identity/store.js";
import { actionFix, adminCommand, type CheckFix, configCommand } from "./web/shared-admin.js";
import { settingHelp } from "./web/shared-settings-help.js";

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
  /** The clock the sign-in store takes; tests pass a fake. */
  readonly clock?: Clock;
  /** The clone Klyro runs from. The verify check takes CLONE_ROOT without it. */
  readonly root?: string;
  /** Whether to check that the clone at `root` and its build are current, which runs git fetch; true unless set to false. */
  readonly checkFreshness?: boolean;
  /** Lets tests reach a fake GitHub. */
  readonly github?: Pick<GitHubConnection, "fetch" | "throttle">;
  /** Lets tests reach a fake Linear. */
  readonly linearFetch?: typeof fetch;
  /** Lets tests reach a fake local model server. */
  readonly localFetch?: typeof fetch;
  /** What a test replaces of the `opencode` runtime. */
  readonly openCode?: NonNullable<ProbeDeps["openCode"]>;
  /** The store whose names the push check and an `opencode` runtime's probe read, and which the `secret store` check opens; tests pass a fake one. Defaults to the one on this machine. */
  readonly secretStore?: SecretStore;
  /** Reads the TLS key exchange of a host's HTTPS port; tests pass a fake. Defaults to probeKeyExchange. */
  readonly keyExchange?: (host: string, port: number) => Promise<KeyExchange>;
  /** Node's OpenSSL version; defaults to process.versions.openssl. */
  readonly openssl?: string;
}

/** What a runtime's probe gets: doctor's own, with the secret store. */
const probeDeps = (deps: DoctorDeps) => ({ ...deps, secrets: secretStore(deps) });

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
  [repoAccess.github.cli.program, repoAccess.github.cli.versionArg, "needed for GitHub sign-in"],
  ["tmux", "-V", "runs manager and worker sessions"],
];

/** Runs every setup check. Never throws: a check that errors reports `fail`. */
export async function runDoctor(deps: DoctorDeps): Promise<CheckResult[]> {
  const remote = remoteReads(deps);
  // Read once for the gates and providers checks; the config and sandbox checks keep their own reads.
  const config = await loadConfig(deps.paths.configFile).then(
    (loaded) => loaded.config,
    () => undefined,
  );
  const inUse = providersInUse(config ?? parseConfig({}));
  const runtimeConfig = config ?? parseConfig({});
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
    ...runtimeChecks(deps, runtimeConfig),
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
    guard("gates", () => checkGates(deps, config)),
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
      const statuses = await Promise.all(wantedJobs(runtimeConfig.sessions.network.egressProxy).map((job) => scheduler.status(job.name)));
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
    guard("verify", () => checkVerify(deps)),
    guard("snapshots", () => checkSnapshots(deps)),
    ...(deps.root !== undefined && deps.checkFreshness !== false
      ? [guard("klyro", () => checkCloneAndBuild(deps, deps.root as string, config?.updates.channel ?? "release")), guard("klyro command", () => checkEntry(deps.root as string))]
      : []),
    guard("auto update", () => checkAutoUpdate(deps)),
    guard("triage", () => checkTriage(deps)),
    guard("job steps", () => checkJobSteps(deps, config)),
    guard("sandbox", () => checkSandbox(deps)),
    guard("environments", () => checkEnvironments(deps, config)),
    guard("secret store", () => checkSecretStore({ env: deps.env, store: secretStore(deps), configDir: deps.paths.configDir })),
    guard("egress proxy", () =>
      checkEgressProxy({ env: deps.env, stateDir: deps.paths.stateDir, logsDir: deps.paths.logsDir, egressProxy: runtimeConfig.sessions.network.egressProxy, clock: deps.clock ?? systemClock }),
    ),
    guard("disk", () => checkDisk(deps)),
    guard("sessions", () => checkRestore(deps)),
    guard("stalls", () => checkStalls(deps)),
    guard("remote", () => checkRemote(deps, remote)),
    guard("identity", () => checkIdentity(deps)),
    guard("key exchange", () => checkKeyExchange(deps, remote)),
    guard("push", () => checkPush(deps)),
    guard("providers", async () => checkProviders(config, inUse)),
    ...inUse.map((id) => PROVIDER_CHECKS[id](deps, runtimeConfig)),
    guard(GITHUB_BUDGET_CHECK, () => checkGitHubBudget(deps)),
    guard("session sign-in", () => checkSessionSignIn(deps)),
    guard("branch protection", () => checkBranchProtection(deps)),
    guard("checks app", () => checkChecksApp(deps)),
  ];
  return Promise.all(checks);
}

/** What the remote and key exchange checks both read, each read at most once per doctor run, and only when a check asks. */
interface RemoteReads {
  record(): Promise<ServeRecord | undefined>;
  self(): Promise<TailscaleSelf>;
}

function remoteReads(deps: DoctorDeps): RemoteReads {
  let record: Promise<ServeRecord | undefined> | undefined;
  let self: Promise<TailscaleSelf> | undefined;
  return {
    record: () => (record ??= new ServeRecordStore(join(deps.paths.stateDir, "remote-serve.json")).read()),
    self: () => (self ??= new Tailscale(deps.run).self()),
  };
}

/**
 * Remote access (SPEC "Remote access"): with it on, Klyro's route must be in
 * tailscale serve as setup added it, pointing at Klyro, with funnel off.
 * Nothing runs while remote access is off.
 */
async function checkRemote(deps: DoctorDeps, reads: RemoteReads): Promise<Omit<CheckResult, "name">> {
  let remote;
  try {
    remote = (await loadConfig(deps.paths.configFile)).config.remote;
  } catch {
    return { status: "ok", detail: "see the config check" };
  }
  if (!remote.enabled || remote.login === null) return { status: "ok", detail: "off" };
  const record = await reads.record();
  const tailscale = new Tailscale(deps.run);
  let health;
  try {
    const [self, status] = await Promise.all([reads.self(), tailscale.serveStatus()]);
    health = checkServe(status, record, self.dnsName, backendUrl(remote.port));
  } catch (error) {
    return { status: "warn", detail: `remote access is on, but Tailscale could not be read: ${(error as Error).message}` };
  }
  // Every remote key can sign, so the owner sees how many there are.
  const keys = await new RemoteKeyStore(remoteKeysFile(deps.paths.stateDir), systemClock).list().catch(() => []);
  const signers = keys.length === 0 ? "no remote passkeys" : `remote passkeys: ${keys.map((k) => k.label).join(", ")}`;
  const full = remote.full ? "full portal on" : "full portal off";
  return health.ok
    ? { status: "ok", detail: `on for ${remote.login}: ${health.detail}; ${signers}; ${full}` }
    : { status: "warn", detail: `${health.detail}; ${signers}; ${full}`, fixes: [{ kind: "page", page: "/settings", section: "access", label: "Set up remote access again in Settings", command: "klyro remote setup" }] };
}

type Finding = Omit<CheckResult, "name">;

/**
 * What a sign-in file holds for this check: "denied" when this process may not
 * read it (a Klyro session's sandbox), "broken" when it cannot be used.
 */
type Kept = "some" | "none" | "denied" | "broken";

const SIGN_IN_CODE_FIX: CheckFix = { kind: "command", command: "klyro identity code", why: "prints a one-time sign-in code, which only you may do, in a terminal outside Klyro sessions" };

/** The passkey's record is unusable: the same advice whether or not the devices could be read. */
const PASSKEY_BROKEN: Finding = {
  status: "warn",
  detail: "sign-in on; the passkey was not checked: its record cannot be used, so remove it and register again with a one-time code",
  fixes: [{ kind: "command", command: "klyro passkey remove", why: "removes the passkey whose record cannot be used; only you may do that" }, SIGN_IN_CODE_FIX],
};

/** Sign-in on, and no device has signed in yet: what the first sign-in needs, by what the passkey's record holds. */
const NO_DEVICE: Readonly<Record<Kept, Finding>> = {
  some: {
    status: "warn",
    detail: "sign-in on, with no sign-in device yet: the page asks for a sign-in, and the first one needs a one-time code; check first that the registered passkey is yours",
    fixes: [{ kind: "command", command: "klyro passkey status", why: "says since when a passkey is registered, so you can tell whether it is yours" }, SIGN_IN_CODE_FIX],
  },
  none: {
    status: "warn",
    detail: "sign-in on, with no sign-in device yet: the page asks for a sign-in, and the first one needs a one-time code, which registers your passkey",
    fixes: [SIGN_IN_CODE_FIX],
  },
  denied: {
    status: "ok",
    detail: "sign-in on, with no sign-in device yet: the first sign-in needs a code from `klyro identity code`; the passkey was not checked: this process may not read it",
  },
  broken: PASSKEY_BROKEN,
};

/** The identity check while sign-in is on, for each pair of what the devices' and the passkey's files hold. */
function signInFinding(devices: Kept, passkey: Kept): Finding {
  switch (devices) {
    case "some":
      return { status: "ok", detail: "sign-in on, with a sign-in device recorded" };
    case "none":
      return NO_DEVICE[passkey];
    case "denied":
      return passkey === "broken" ? PASSKEY_BROKEN : { status: "ok", detail: "sign-in on; the sign-in devices were not checked: this process may not read them" };
    case "broken":
      return {
        status: "warn",
        detail: "sign-in on, but the record of sign-in devices cannot be used, so nobody can sign in",
        fixes: [{ kind: "command", command: "klyro identity reset", why: "forgets every sign-in device and session and prints a new code; only you may do that, in a terminal outside Klyro sessions" }],
      };
  }
}

/**
 * Passkey sign-in (SPEC "Identity"), which covers the localhost page and the
 * Tailscale page: whether it is on, and what the owner's first sign-in needs.
 * `klyro update` prints this after an update. It names no credential id, device
 * label or path, so it never repeats an error's own text.
 */
async function checkIdentity(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  let config;
  try {
    config = (await loadConfig(deps.paths.configFile)).config;
  } catch {
    return { status: "ok", detail: "see the config check" };
  }
  const { identity, remote } = config;
  if (!identity.signIn) {
    const who = remote.enabled ? "local programs, and your devices let in over Tailscale, get in without a sign-in" : "local programs get in without a sign-in";
    const full = remote.enabled && remote.full ? "; the full portal is open to those devices" : "";
    return {
      status: "warn",
      detail: `sign-in off: ${who}${full}`,
      fixes: [settingLink("identity.signIn", configCommand("identity.signIn", "true"))],
    };
  }
  const [devices, passkey] = await Promise.all([
    keptState(async () => (await new IdentityStore(deps.paths.stateDir, deps.clock ?? systemClock).devices()).length > 0),
    keptState(async () => (await new PasskeyStore(passkeyFile(deps.paths.stateDir)).read()) !== undefined),
  ]);
  return signInFinding(devices, passkey);
}

/** Whether `holds` finds something in a sign-in file, or why it cannot tell. */
async function keptState(holds: () => Promise<boolean>): Promise<Kept> {
  try {
    return (await holds()) ? "some" : "none";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM" || code === "EACCES" ? "denied" : "broken";
  }
}

type PushKey = keyof typeof PUSH_SECRETS;
const PUSH_KEY_WORDS: Readonly<Record<PushKey, string>> = { production: "Apple production", sandbox: "Apple sandbox", google: "Google" };

/**
 * Push notifications (SPEC "Push notifications"): whether a key is set for
 * each phone that counts. The Health page runs it again and again, so it reads
 * only the names of the stored keys, and asks neither Apple nor Google.
 */
async function checkPush(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  if (inSession(deps.env)) return { status: "ok", detail: "not checked in a Klyro session" };
  let names: ReadonlySet<string>;
  let phones: readonly PushPhone[];
  try {
    names = new Set(await secretStore(deps).list());
    const read = await countingPhones(deps);
    if ("unreadable" in read) throw read.unreadable;
    phones = read.phones;
  } catch (error) {
    return { status: "warn", detail: `not checked: ${error instanceof Error ? error.message : String(error)}` };
  }
  const isSet = (key: PushKey) => names.has(PUSH_SECRETS[key]);
  const missing = new Map<PushKey, string>();
  for (const phone of phones) {
    const key = phone.platform === "ios" ? phone.environment : "google";
    const words = PUSH_PLATFORM_WORDS[phone.platform];
    if (!isSet(key)) missing.set(key, phone.platform === "ios" ? `${words} (${phone.environment})` : words);
  }
  if (missing.size > 0) {
    return {
      status: "warn",
      detail: `a registered phone gets no push, since no key is set for ${[...missing.values()].join(", ")}`,
      fixes: [...missing.keys()].map((key) => ({ kind: "command", command: PUSH_SETUP[key], why: `sets the ${PUSH_KEY_WORDS[key]} key from the file you downloaded; only you may do that, in a terminal outside Klyro sessions` })),
    };
  }
  const set = (Object.keys(PUSH_SECRETS) as PushKey[]).filter(isSet).map((key) => PUSH_KEY_WORDS[key]);
  if (set.length === 0) return { status: "ok", detail: "push notifications are not set up" };
  return { status: "ok", detail: `keys set: ${set.join(", ")}; \`klyro push status\` checks them, and \`klyro push test\` tries them with Apple and Google` };
}

/**
 * The TLS key exchange of the remote portal's endpoint (docs/security/crypto-policy.md
 * "Key exchange"). tailscale serve terminates its TLS, so doctor connects to
 * it as a client, with certificate checks on, and reads the group. It never
 * fails: anything that stops it from probing is the remote check's to report.
 */
async function checkKeyExchange(deps: DoctorDeps, reads: RemoteReads): Promise<Omit<CheckResult, "name">> {
  let remote;
  try {
    remote = (await loadConfig(deps.paths.configFile)).config.remote;
  } catch {
    return { status: "ok", detail: "see the config check" };
  }
  if (!remote.enabled || remote.login === null) return { status: "ok", detail: "remote access off; Klyro terminates no TLS itself" };
  let host;
  let port;
  try {
    const record = await reads.record();
    host = record === undefined ? "" : (await reads.self()).dnsName;
    port = record?.port;
  } catch {
    return { status: "ok", detail: "not checked: see the remote check" };
  }
  if (port === undefined || host === "") return { status: "ok", detail: "not checked: see the remote check" };
  const where = `https://${host}:${port}`;
  const probe = deps.keyExchange ?? ((h: string, p: number) => probeKeyExchange({ host: h, port: p, servername: h }));
  let result;
  try {
    result = await probe(host, port);
  } catch (error) {
    return { status: "warn", detail: `could not connect to ${where}: ${(error as Error).message}` };
  }
  return judgeKeyExchange(result, where, deps.openssl ?? process.versions.openssl);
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

const VERIFY_FIX: CheckFix = { kind: "command", command: "klyro verify", why: "checks again and shows what is wrong; it can take a while and uses the network" };

/**
 * The last `klyro verify` (SPEC "Verifying an install"), as verify.json holds
 * it. It never starts a run. The detail goes over Tailscale with GET /now, so
 * it takes from the file only the date, the names of the failed checks,
 * whether the release was checked and whether the build differs.
 */
async function checkVerify(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  const last = await readLastVerify(deps.paths.stateDir);
  if (last === "none") return { status: "ok", detail: "never run; `klyro verify` checks this install" };
  if (last === "unreadable") return { status: "warn", detail: "the last result cannot be read", fixes: [VERIFY_FIX] };
  const root = deps.root ?? CLONE_ROOT;
  if (last.root !== root) return { status: "ok", detail: "the last run checked another clone; `klyro verify` checks this one" };
  const failed = last.checks.filter((check) => check.status === "fail").map((check) => check.name);
  const release = last.checks.find((check) => check.name === "release");
  const passed = `the run at ${last.at} passed${release?.status === "skip" ? ", without checking the release" : ""}`;
  const outcome = failed.length > 0 ? `the run at ${last.at} failed: ${failed.join(", ")}` : passed;
  const why = await whyUnfit(last, root);
  if (why !== undefined) {
    const detail = `${outcome}, but ${why}; \`klyro verify\` checks again`;
    return failed.length > 0 ? { status: "warn", detail, fixes: [VERIFY_FIX] } : { status: "ok", detail };
  }
  // Not a warning: the same commit may never give the same bytes on this platform, and a warning that never ends would hide others.
  const differs = last.checks.some((check) => check.name === "build" && check.status === "warn");
  if (failed.length === 0) return { status: "ok", detail: differs ? `${outcome}, but the build differs from the published one` : outcome };
  // Past the newest release is a normal state (README, "Follow signed releases").
  if (failed.length === 1 && release?.status === "fail" && release.reason === "not-at-release") {
    return { status: "warn", detail: `${outcome}; the checkout is not at a release, and the next signed one brings it back`, fixes: [VERIFY_FIX] };
  }
  return { status: "fail", detail: outcome, fixes: [VERIFY_FIX] };
}

/** Why the last run's result may not be about what is installed now, or undefined when it is. */
async function whyUnfit(last: LastVerify, root: string): Promise<string | undefined> {
  const [lock, build] = await Promise.all([lockDigest(root), readBuildStamp(root)]);
  if (last.lock !== undefined && lock !== undefined && last.lock !== lock) return "the dependencies changed since";
  if (last.build !== undefined && build !== undefined && (last.build.commit !== build.commit || last.build.dirty !== build.dirty)) return "Klyro's build changed since";
  const known = last.lock !== undefined && lock !== undefined && last.build !== undefined && build !== undefined;
  return known ? undefined : "it is not known whether that still fits what is installed";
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
    if (error instanceof SnapshotError) return { status: "fail", detail: error.message, fixes: [settingLink("snapshots.dir")] };
    throw error;
  }
  const now = deps.now ?? Date.now();
  let newest;
  try {
    newest = await newestSnapshot(dir);
  } catch (error) {
    // Only the file system's own refusal points at the setting, such as a file in the folder's place, or a folder Klyro may not read.
    if (error instanceof Error && "syscall" in error) return { status: "fail", detail: error.message, fixes: [settingLink("snapshots.dir")] };
    throw error;
  }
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

const UPDATE_FIX: CheckFix = { kind: "page", page: "/updates", label: "Update in System > Updates", command: "klyro update" };

/**
 * The fixes of a reason that stops an update. The page's Update helps only
 * where an update can go ahead: on `release` it refuses for these reasons, and
 * a first trust needs the owner at a terminal.
 */
function updateFixes(channel: UpdateChannel, code: StopCode | undefined): readonly CheckFix[] {
  if (channel === "branch") return [UPDATE_FIX];
  switch (code) {
    case "untrusted":
      return [{ kind: "command", command: "klyro update", why: "trusts the keys of the first signed release, so compare the fingerprints it prints before you answer yes; only a terminal can do that" }];
    case "refused":
    case "unavailable":
    case "rejected-tag":
    case "local-changes":
    case "local-commits":
    case "no-upstream":
    case "not-a-clone":
      return [];
    case "fetch-failed":
    // A skip that is none of these, such as files an interrupted update left.
    case undefined:
      return [UPDATE_FIX];
    default: {
      const unhandled: never = code;
      return unhandled;
    }
  }
}

/** A check's `fixes`, left out when there is none. */
const withFixes = (fixes: readonly CheckFix[]) => (fixes.length > 0 ? { fixes } : {});

/** Why dist/ is not the build of `commit`, if it is not. */
async function staleBuild(root: string, commit: string): Promise<string | undefined> {
  const stamp = await readBuildStamp(root);
  if (stamp === undefined) return "dist/ has no build stamp";
  return stamp.commit !== commit ? `dist/ was built from ${short(stamp.commit)} but the checkout is at ${short(commit)}` : undefined;
}

/** On `release`: warns when a signed release waits, or a reason keeps the clone from one, or dist/ was built from another commit. */
async function checkRelease(access: ReleaseDeps): Promise<Omit<CheckResult, "name">> {
  const { root } = access;
  // Its own fetch, which it goes by: the record of a rejected tag is the page's and the run's.
  if (!(await isClone(access))) return { status: "ok", detail: `${root} is not a git checkout; not checked` };
  const fetched = await fetchReleaseTags(access);
  const survey = await surveyClone(access, { channel: "release", fetch: async () => fetched });
  const { head, upstream = "", target } = survey;
  const blocked = firstBlock(survey);
  const context = { root, head: head ?? "", upstream };
  const sentence = blocked?.message ?? (target?.kind === "target" && target.tag !== undefined ? releaseSentence(target, context) : releaseSentence({ kind: "none" }, context));
  const stale = head === undefined ? undefined : await staleBuild(root, head);
  const unfetched = !fetched.fetched && blocked?.code !== "rejected-tag" ? `judged by the tags the clone holds: ${releaseSentence(fetched, context)}` : undefined;
  const detail = ["follows signed releases", sentence, unfetched, stale].filter((part) => part !== undefined).join("; ");
  if (blocked !== undefined) return { status: "warn", detail, ...withFixes(updateFixes("release", blocked.code)) };
  if (target?.kind === "target" || stale !== undefined) return { status: "warn", detail, fixes: [UPDATE_FIX] };
  return { status: "ok", detail: `${short(context.head)} in ${root}, ${detail}` };
}

/** Warns when the clone is behind what updates follow, or dist/ was built from another commit. */
async function checkCloneAndBuild(deps: DoctorDeps, root: string, channel: UpdateChannel): Promise<Omit<CheckResult, "name">> {
  // Never stop at a password, passphrase or host-key prompt: doctor runs unattended too.
  const env = { ...deps.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };
  const timeoutMs = 20_000;
  if (channel === "release") return checkRelease({ root, run: deps.run, stateDir: deps.paths.stateDir, env, timeoutMs });
  const git = (...args: string[]) => deps.run("git", ["-C", root, ...args], { timeoutMs, env });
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
    const target = await resolveUpdateTarget({ root, run: deps.run, stateDir: deps.paths.stateDir, env, timeoutMs }, "branch");
    const behind = target.kind === "target" ? await git("rev-list", "--count", `HEAD..${target.commit}`) : undefined;
    const count = Number(behind?.stdout.trim());
    const stale = fetched.code === 0 ? "" : " as last fetched (could not fetch it now)";
    if (behind?.code === 0 && count > 0) warnings.push(`${count} ${count === 1 ? "commit" : "commits"} behind ${name}${stale}`);
    tracking = `, tracking ${name}${fetched.code === 0 ? "" : " (could not fetch it)"}`;
  }
  const stamp = await readBuildStamp(root);
  const stale = await staleBuild(root, commit);
  if (stale !== undefined) warnings.push(stale);
  if (warnings.length > 0) return { status: "warn", detail: warnings.join("; "), fixes: [UPDATE_FIX] };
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
  const { auto, channel, intervalMinutes } = config.updates;
  if (!auto) return { status: "ok", detail: "off" };
  const state = await readAutoState(deps.paths.stateDir);
  const skipReason = redactUrl(state.skipReason ?? state.last?.message ?? "");
  if (state.failed !== undefined) {
    const failed = `the update to ${short(state.failed.commit)} failed: ${redactUrl(state.failed.message)}`;
    // The newest check stopped before it could tell whether that commit is still the target, so its reason comes first to fix.
    if (newestSkipCounted(state)) return { status: "warn", detail: `${failed}; the newest check was skipped: ${skipReason}`, ...withFixes(updateFixes(channel, state.skipCode)) };
    return { status: "warn", detail: `${failed}; auto update waits for another version or \`klyro update\``, fixes: [UPDATE_FIX] };
  }
  if (state.skips >= AUTO_SKIP_THRESHOLD) {
    return { status: "warn", detail: `skipped the last ${state.skips} checks: ${skipReason}`, ...withFixes(updateFixes(channel, state.skipCode)) };
  }
  const checked = state.lastCheckAt !== undefined ? `last checked ${state.lastCheckAt}` : "not checked yet";
  return { status: "ok", detail: `on, every ${intervalMinutes} minutes; ${checked}` };
}

/** A due triage held back for longer than this by an earlier one's session is a warning. */
const TRIAGE_HELD_WARN_MS = 24 * 60 * 60_000;

/** The triage's recorded runs, whether its session is alive, and what its stop rule says. */
async function triageStop(deps: DoctorDeps, log: FrictionLog, config: KlyroConfig) {
  const { stateDir } = deps.paths;
  const runs = await readTriageRuns({ stateDir, friction: await log.read(), usage: false });
  // When tmux cannot be asked, the session counts as not alive.
  const live = await new Tmux(deps.run, deps.clock ?? systemClock, deps.env).list().catch(() => []);
  const inFlight = live.some((s) => s.name === TRIAGE_SESSION && s.alive);
  return { runs, inFlight, ...triagePause(runs, config.selfImprovement.triageStopAfter, await readResumedAt(stateDir), inFlight) };
}

/** Warns when the triage's stop rule has paused it, or an earlier triage's session has held a due one back for over a day. */
async function checkTriage(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  let config;
  try {
    config = (await loadConfig(deps.paths.configFile)).config;
  } catch (error) {
    if (error instanceof ConfigError) return { status: "warn", detail: "not checked: the config cannot be read" };
    throw error;
  }
  if (!config.selfImprovement.enabled) return { status: "ok", detail: "off (selfImprovement.enabled)" };
  const { stateDir } = deps.paths;
  const log = new FrictionLog({ stateDir, clock: systemClock });
  const { runs, inFlight, ...state } = await triageStop(deps, log, config);
  if (state.paused) {
    return { status: "warn", detail: `paused: the last ${state.idleRuns} runs fixed nothing and opened no PR or issue`, fixes: [actionFix("triage-resume")] };
  }
  const now = doctorClock(deps).now();
  const hold = inFlight ? await readTriageHold(stateDir, now) : undefined;
  if (hold !== undefined && now - Date.parse(hold.since) > TRIAGE_HELD_WARN_MS) {
    const waiting = (await log.pending()).length;
    const session = await sessionRegistry(deps.paths).get(TRIAGE_SESSION).catch(() => undefined);
    if (waiting > 0 && session?.startedAt === hold.startedAt) {
      const when = (iso: string) => `${localDate(Date.parse(iso), config.timeZone)} ${localTime(Date.parse(iso), config.timeZone)}`;
      return {
        status: "warn",
        detail: `held back since ${when(hold.since)} by the ${TRIAGE_SESSION} session started ${when(hold.startedAt)}: ${HOLD_WORDS[hold.reason]}; ${waiting} friction entr${waiting === 1 ? "y waits" : "ies wait"}`,
        fixes: [{ kind: "command", command: `klyro session stop ${TRIAGE_SESSION}`, why: "ends that session, so look at it first; the next hourly run then starts a new triage" }],
      };
    }
  }
  return { status: "ok", detail: runs.length === 0 ? "no runs yet" : `${runs.length} run${runs.length === 1 ? "" : "s"} recorded` };
}

/**
 * The steps of the scheduled jobs that keep failing: a warning while a triage
 * can still settle each, and a failure, which reaches the Inbox, once none will.
 */
async function checkJobSteps(deps: DoctorDeps, config: KlyroConfig | undefined): Promise<Omit<CheckResult, "name">> {
  const now = doctorClock(deps).now();
  const failing = await failingSteps(deps.paths.stateDir, now);
  if (failing.length === 0) return { status: "ok", detail: `no step of a scheduled job has failed ${FAILURES_IN_A_ROW} times in a row` };
  const timeZone = (config ?? parseConfig({})).timeZone;
  const noTriage = await whyNoTriage(deps, config);
  const lines = failing.map(({ step, record }) => {
    const unsettled = isFault(record) ? whyUnsettled(step, record, noTriage, now) : undefined;
    const first = Date.parse(record.firstAt);
    const since = `${localDate(first, timeZone)} ${localTime(first, timeZone)}`;
    const entry = record.entry !== undefined ? `friction entry ${record.entry}` : "not filed yet";
    return { unsettled, text: `${step} failed ${record.failures} times in a row since ${since}: ${safeText(record.error)} (${entry}${unsettled !== undefined ? `; ${unsettled}` : ""})` };
  });
  return { status: lines.some((line) => line.unsettled !== undefined) ? "fail" : "warn", detail: lines.map((line) => line.text).join("; ") };
}

/** Why no triage starts for any entry; undefined when one can. */
async function whyNoTriage(deps: DoctorDeps, config: KlyroConfig | undefined): Promise<string | undefined> {
  if (config === undefined) return "no triage can start: the config cannot be read";
  if (!config.selfImprovement.enabled) return "no triage starts: selfImprovement.enabled is off";
  const log = new FrictionLog({ stateDir: deps.paths.stateDir, clock: systemClock });
  // The triage check reports a record it cannot read.
  const paused = await triageStop(deps, log, config).then((stop) => stop.paused, () => false);
  return paused ? "no triage starts: its stop rule paused it" : undefined;
}

/** Why the triage will not settle a step that keeps failing, so that the owner has to; undefined while it still may. */
function whyUnsettled(step: JobStep, record: JobFailure, noTriage: string | undefined, now: number): string | undefined {
  if (step === TRIAGE_STEP) return "the triage itself fails, so none can fix it";
  if (noTriage !== undefined) return noTriage;
  const filed = record.filedAt !== undefined && now - Date.parse(record.filedAt) >= UNSETTLED_AFTER_MS;
  return filed ? `it still fails ${UNSETTLED_AFTER_DAYS} days after it was filed` : undefined;
}

async function checkGitHub(deps: DoctorDeps, config: KlyroConfig): Promise<CheckResult> {
  let credentials;
  try {
    credentials = await obtainCredentials(deps.env, deps.run, { ...deps.github, maxRetryAfterSeconds: 0, onWarn: () => {}, budget: budgetTarget(deps.paths.stateDir, deps.env, doctorClock(deps)), outgoing: undefined });
  } catch (error) {
    // Says nothing about the sign-in, so it must not send the owner to sign in again.
    if (error instanceof SignInTimeoutError) {
      return { name: "github", status: "warn", detail: `not checked: ${error.message}. The machine may be busy; run the checks again` };
    }
    return {
      name: "github",
      status: "fail",
      detail: (error as Error).message,
      fixes: [githubSignInLink(GH_LOGIN_COMMAND)],
    };
  }
  return guard("github", async () => {
    const host = new GitHubCodeHost(credentials.client);
    const viewer = await host.viewer();
    const { remaining, limit, resetAt } = viewer.rateLimit;
    const low = remaining < limit * 0.1;
    const signedIn = `signed in as ${viewer.login} (token from ${credentials.source}); ${remaining}/${limit} API points left${low ? `, resets ${resetAt}` : ""}`;
    // The configured Linear repo is independent of the registry, which has its own check.
    if (low) return { status: "warn", detail: signedIn };
    let repos = await trackRepos(deps).catch((): string[] => []);
    const mapped = mappedRepo(config.providers);
    if (mapped !== undefined) repos = [mapped, ...repos.filter((repo) => repo !== mapped)];
    const lines: string[] = [];
    for (const repo of repos.slice(0, TOKEN_REPOS_MAX)) {
      const line = await tokenLine(deps, host, repo);
      if (line !== undefined) lines.push(line);
    }
    const more = repos.length - TOKEN_REPOS_MAX;
    const parts = [signedIn, ...lines, ...(more > 0 ? [`${more} more ${more === 1 ? "repo" : "repos"} not checked`] : [])];
    return { status: lines.length > 0 ? "warn" : "ok", detail: parts.join("; ") };
  });
}

/**
 * Whether sessions, which never get a token variable (src/sessions/tmux.ts),
 * have the sign-in of `gh` where the owner's shell sets one. It asks `gh`
 * only then: with no variable, the github check asks the same thing.
 */
async function checkSessionSignIn(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  const name = tokenVariable(deps.env);
  if (name === undefined) return { status: "ok", detail: "no token variable is set here; the github check covers the sign-in of gh" };
  switch (await ghSignIn(deps.env, deps.run)) {
    case "signed-in":
      return { status: "ok", detail: `sessions use the sign-in of gh; ${name} is for your own commands only` };
    case "timed-out":
      return { status: "warn", detail: "not checked: gh did not answer within 30 seconds. The machine may be busy; run the checks again" };
    case "not-installed":
      return { status: "warn", detail: "not checked: gh is not installed" };
    case "signed-out":
      return {
        status: "warn",
        detail: `${name} does not reach sessions, and gh has no sign-in of its own`,
        fixes: [githubSignInLink(GH_LOGIN_COMMAND_NO_VARIABLES)],
      };
  }
}

/** The link to the code host in Settings, below the row that leads to the page that signs in to GitHub, with the command that does the same in a terminal. */
function githubSignInLink(command: string): CheckFix {
  return { kind: "page", page: "/settings", setting: "providers.codeHost", label: "Sign in to GitHub in Settings", command };
}

/** The most track repos the github check reads per run, so its cost stays bounded. */
const TOKEN_REPOS_MAX = 10;

/**
 * One repo's line for the github check, or undefined when the token can do
 * what Klyro needs there. Only fixed phrases, the repo name and a numeric
 * status reach the line: never the token, the scopes header or GitHub's text.
 */
async function tokenLine(deps: DoctorDeps, host: GitHubCodeHost, repo: string): Promise<string | undefined> {
  const [owner = "", name = ""] = repo.split("/");
  try {
    const gaps = tokenGaps(await host.tokenAccess(owner, name));
    return gaps.length > 0 ? `${repo}: ${gaps.join(", ")}` : undefined;
  } catch (error) {
    if (rateLimitedUntil(error, deps.now ?? Date.now(), 0) !== undefined) return `${repo}: not checked (rate limited)`;
    const e = error as { status?: unknown; response?: unknown };
    const status = typeof e.status === "number" ? e.status : undefined;
    if (status === 401 || status === 403 || status === 404) return `${repo}: not readable with this token (${status})`;
    if (e.response === undefined) return `${repo}: not checked (no answer)`;
    return `${repo}: not checked (${status ?? "unknown"})`;
  }
}

/** Each provider's own reachable and signed-in check, one per `TrackerId`, so a new provider cannot compile without one. */
const PROVIDER_CHECKS: Readonly<Record<TrackerId, (deps: DoctorDeps, config: KlyroConfig) => Promise<CheckResult>>> = {
  github: checkGitHub,
  linear: (deps, config) => guard("linear", () => checkLinear(linearSetup(deps.paths, config.providers, undefined), settingLink("providers.linear"), deps.linearFetch)),
};

/** Names the tracker, the default code host and the providers in use; the defaults when the config cannot be read. */
function checkProviders(config: KlyroConfig | undefined, inUse: readonly TrackerId[]): Omit<CheckResult, "name"> {
  const ids = inUse.join(", ");
  if (config === undefined) return { status: "warn", detail: `not read: see the config check; checking the defaults (in use: ${ids})` };
  const { tracker, codeHost, repoCodeHosts } = config.providers;
  const own = Object.keys(repoCodeHosts).length;
  const repos = own > 0 ? `, own code host for ${own} ${own === 1 ? "repo" : "repos"}` : "";
  return { status: "ok", detail: `tracker ${tracker}, code host ${codeHost}${repos}; in use: ${ids}` };
}

/** Whether workers get their runtime's sandbox here, as the runtime's own check says, and which writable folders stay closed to them there. */
async function checkSandbox(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  let config;
  try {
    config = (await loadConfig(deps.paths.configFile)).config;
  } catch (error) {
    if (error instanceof ConfigError) return { status: "warn", detail: "not checked: the config cannot be read" };
    throw error;
  }
  const options = config.sessions.sandbox;
  const workerRuntime = () => resolveRuntime(config, roleRuntime(config, "worker"), probedRuntimeDeps(probeDeps(deps)));
  if (!options.enabled) {
    const fixes = [settingLink("sessions.sandbox.enabled", configCommand("sessions.sandbox.enabled", "true"))];
    let needing: KnownRuntime | undefined;
    try {
      needing = workerRuntime();
    } catch {
      // One that does not resolve is its own check's to report.
    }
    if (needing?.security.sandboxRequired === true) {
      return { status: "fail", detail: `off (sessions.sandbox.enabled): no worker starts on ${needing.displayName} without it`, fixes };
    }
    return { status: "warn", detail: "off (sessions.sandbox.enabled): workers run without deny rules or the Bash sandbox", fixes };
  }
  const runtime = workerRuntime();
  const support = await cachedReadiness(deps, runtime, localModelOf(config, runtime.id));
  if (support.cause === "model-server") return { status: "fail", detail: `no worker starts on runtime ${runtime.id}: ${support.detail}` };
  if (!support.ok) {
    if (runtime.security.sandboxRequired === true) {
      return { status: "fail", detail: `${support.detail}; no worker starts without it, whatever sessions.sandbox.whenUnavailable says` };
    }
    return options.whenUnavailable === "refuse"
      ? { status: "fail", detail: `${support.detail}; no worker starts until it is fixed (or set sessions.sandbox.whenUnavailable to "guard-only")` }
      : { status: "warn", detail: `${support.detail}; workers run with the guard and deny rules only (sessions.sandbox.whenUnavailable is "guard-only")` };
  }
  // Looked at on every run, since a link can come after the kept answer.
  const closed = runtime.security.closedFolders?.([...new Set([...DEFAULT_WRITABLE, ...options.writable])], deps.home ?? homedir()) ?? [];
  if (closed.length === 0) return { status: "ok", detail: support.detail };
  const [what, them] = closed.length === 1 ? ["is a link or below one", "it"] : ["are links or below one", "them"];
  return {
    status: "warn",
    detail: `${support.detail}; ${closed.map(safeText).join(", ")} ${what}, so a worker on ${runtime.displayName} cannot write to ${them}`,
  };
}

/** Which workers get no secrets, and what is wrong with a bound environment: src/doctor-secrets.ts with what is on this machine. */
function checkEnvironments(deps: DoctorDeps, config: KlyroConfig | undefined): Promise<Omit<CheckResult, "name">> {
  return checkSecrets(deps.env, config, (loaded) => ({
    environments: environmentStore(deps),
    store: secretStore(deps),
    tracks: trackRegistry(deps.paths),
    sessions: { stateDir: deps.paths.stateDir, tmux: new Tmux(deps.run, deps.clock ?? systemClock, deps.env), registry: sessionRegistry(deps.paths) },
    runtimeOf: (id) => resolveRuntime(loaded, id, probedRuntimeDeps(probeDeps(deps))),
    readiness: (runtime) => cachedReadiness(deps, runtime, localModelOf(loaded, runtime.id)),
    settingLink,
  }));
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
  const held = state.kept.filter((k) => k.waiting !== true);
  const waiting = state.kept.length - held.length;
  // One kept for ignored files is counted apart, naming the folders. The janitor stops at that
  // reason, so its commits were not checked: the text says so rather than call it safe.
  const files = held.filter((k) => k.ignored !== undefined);
  const work = held.filter((k) => k.ignored === undefined);
  const size = (list: typeof held) => list.reduce((sum, k) => sum + (k.bytes ?? 0), 0);
  const keptBytes = size(held);
  const swept = `${state.worktrees.count} worktrees, those not in use ${formatBytes(state.worktrees.bytes)} as of ${new Date(state.lastRun).toISOString()}; last sweep freed ${formatBytes(state.last.bytes)}; ${docker}`;
  const waitingText = waiting > 0 ? `; ${waiting} waiting to be restored` : "";
  const parts = [
    ...(work.length > 0 ? [`${work.length} with work not on GitHub (${formatBytes(size(work))})`] : []),
    ...(files.length > 0 ? [`${files.length} for ignored files outside janitor.disposableIgnored, commits not checked (${formatBytes(size(files))}; ${ignoredText(files)})`] : []),
  ];
  if (held.length > 0 && keptBytes >= janitor.warnGb * 1e9) {
    return {
      status: "warn",
      detail: `${held.length} kept worktree${held.length === 1 ? "" : "s"} hold ${formatBytes(keptBytes)} (over janitor.warnGb): ${parts.join(", ")}. ${swept}${waitingText}`,
      fixes: [actionFix("janitor-status", "List the kept worktrees")],
    };
  }
  return { status: "ok", detail: `${swept}${parts.length > 0 ? `; kept ${parts.join(", ")}` : ""}${waitingText}` };
}

/** The ignored folders and files that keep worktrees most often, with how many each keeps; at most 3. */
function ignoredText(kept: readonly { readonly ignored?: readonly string[] | undefined; readonly ignoredMore?: number | undefined }[]): string {
  const counts = new Map<string, number>();
  for (const k of kept) for (const name of k.ignored ?? []) counts.set(name, (counts.get(name) ?? 0) + 1);
  const top = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3);
  // Names past the janitor's cap are only counted; they add to the rest.
  const rest = counts.size - top.length + kept.reduce((sum, k) => sum + (k.ignoredMore ?? 0), 0);
  return `${top.map(([name, n]) => `${safeText(name)} in ${n}`).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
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

/** How far back the gates check counts the decisions managers made without asking. */
const DECIDED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Every gate looser than its default, `selfImprovement.autoMerge` while it is
 * on, `selfImprovement.requireSignature` and `selfImprovement.qualityGate` while
 * they are off, how many decisions managers made without asking lately, and each
 * skipped-gate record whose comment still waits (SPEC "Gates"). Always ok: the
 * owner chose it, so it is named without a warning. `config` is undefined when
 * it cannot be read.
 */
async function checkGates(deps: DoctorDeps, config: KlyroConfig | undefined): Promise<Omit<CheckResult, "name">> {
  const onOff = (name: GateName, value: boolean) => `${name} is ${value ? "on" : "off"}`;
  const gates = config?.gates;
  const looser = gates === undefined ? [] : GATE_NAMES.filter((name) => gateLooser(name, gates[name])).map((name) => `gates.${onOff(name, gates[name])}`);
  const is = (value: string | readonly string[]) => (typeof value === "string" ? `is ${value}` : `has ${value.length} ${value.length === 1 ? "entry" : "entries"}`);
  if (gates !== undefined) looser.push(...GLOBAL_GATE_NAMES.filter((name) => gateLooser(name, gates[name])).map((name) => `gates.${name} ${is(gates[name])}`));
  if (config?.selfImprovement.autoMerge === true) looser.push(`selfImprovement.autoMerge is on${updatesFromBranch(config) ? ", but does nothing while updates.auto is on and updates.channel is branch" : ""}`);
  if (config?.selfImprovement.requireSignature === false) looser.push("selfImprovement.requireSignature is off");
  if (config?.selfImprovement.qualityGate === false) looser.push("selfImprovement.qualityGate is off");
  const bus = eventBus(deps);
  const since = (deps.now ?? Date.now()) - DECIDED_WINDOW_MS;
  let decided = 0;
  const unread: string[] = [];
  for (const entry of await trackRegistry(deps.paths).list()) {
    try {
      decided += (await bus.read(entry.ref)).filter((e) => e.type === "gate-skipped" && e.detail.includes(DECIDED_WITHOUT_ASKING) && Date.parse(e.at) >= since).length;
    } catch {
      unread.push(`${formatTicketRef(entry.ref)}: event log not readable, uses not counted`);
    }
    // A gate the track only inherits is already named as gates.<name>.
    const own = looserGates(entry).filter((gate) => gate.from === "track");
    looser.push(...own.map(({ name }) => `${formatTicketRef(entry.ref)}: ${onOff(name, entry.switches[name])}`));
  }
  const state = await new ClerkStateStore(join(deps.paths.stateDir, "clerk.json")).read();
  const records = Object.entries(state.gateRecords ?? {})
    .filter(([, record]) => record.confirmed)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, record]) => `${safeText(record.pr)}: gate record comment not posted yet`);
  const uses = [...(decided > 0 ? [`${decided} ${DECIDED_WITHOUT_ASKING} in the last 7 days (klyro events)`] : []), ...unread];
  if (gates === undefined) return { status: "ok", detail: ["global gates not checked: the config cannot be read", ...looser, ...uses, ...records].join("; ") };
  if (looser.length === 0) return { status: "ok", detail: ["every gate at its default", ...uses, ...records].join("; ") };
  return { status: "ok", detail: `looser than the default: ${[...looser, ...uses, ...records].join("; ")}` };
}

/** The most entries the `stalls` check names. */
const STALL_ITEMS = 5;

/**
 * Sessions the clerk's stall watchdog found stalled with nothing it could name,
 * past its threshold (SPEC "Stall watchdog"): one `stallLine` each, with no
 * screen text. Then the stuck workers their manager has not cleared, and managers that did not brief a short track.
 * The clerk's own entries, PRs stuck in review, come before them all, so no number of stalled sessions hides one.
 */
async function checkStalls(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  const state = await new ClerkStateStore(join(deps.paths.stateDir, "clerk.json")).read();
  const now = deps.now ?? Date.now();
  const stalled = healthStalls(state.watchdog);
  // What is a manager's to clear; a session the watchdog names as well counts once.
  const named = new Set(stalled.map((e) => e.session));
  const left = escalationsOf(state).filter((e) => e.forManager && !named.has(e.session));
  const texts = (own: boolean) => left.filter((e) => (e.session === CLERK_SESSION) === own).map((e) => safeText(e.text));
  const lines = [...texts(true), ...stalled.map((e) => stallLine(e, now)), ...texts(false)];
  if (lines.length === 0) return { status: "ok", detail: "no stalled sessions" };
  const items = lines.slice(0, STALL_ITEMS);
  const more = lines.length > STALL_ITEMS ? `; and ${lines.length - STALL_ITEMS} more` : "";
  return { status: "warn", detail: `${lines.length} stalled: ${items.join("; ")}${more}` };
}

/** The sandbox probe and `claude --version` are kept this long: doctor runs on every Now page load. */
export const SANDBOX_CACHE_MS = 60 * 60_000;

/** A no is kept only this long where the runtime uses a model server on this machine, so a server that was started counts soon. */
export const LOCAL_MODEL_RETRY_MS = 5 * 60_000;

/** Raise it when a runtime's check tries something new, so no answer of the older check is used. */
const SANDBOX_CHECK = 6;

/** The model server on this machine that the runtime `id` uses for sessions, or undefined. */
function localModelOf(config: KlyroConfig, id: string): LocalModelSettings | undefined {
  const entry = runtimeEntries(config)[id];
  return entry?.kind === "codex" ? entry.localModel : undefined;
}

/** What `sandbox.json` holds. The runtime's command is under `claude`, as in older files. */
interface KeptReadiness {
  readonly at: number;
  readonly check?: number;
  readonly platform: string;
  readonly claude: string;
  readonly localModel?: LocalModelSettings;
  readonly support: SandboxSupport;
}

/** The checks that run now in this process, by what decides their answer. */
const readinessNow = new Map<string, Promise<SandboxSupport>>();

/** The runtime's readiness, kept or asked now. Calls at once for the same cache file, platform, command and model server share one answer. */
function cachedReadiness(deps: DoctorDeps, runtime: KnownRuntime, localModel: LocalModelSettings | undefined): Promise<SandboxSupport> {
  const file = join(deps.paths.cacheDir, "sandbox.json");
  const key = JSON.stringify([file, deps.platform, runtime.command, localModel?.baseUrl, localModel?.model, localModel?.contextTokens]);
  const running = readinessNow.get(key);
  if (running !== undefined) return running;
  const answer = keptOrAskedReadiness(deps, file, runtime, localModel).finally(() => readinessNow.delete(key));
  readinessNow.set(key, answer);
  return answer;
}

async function keptOrAskedReadiness(deps: DoctorDeps, file: string, runtime: KnownRuntime, localModel: LocalModelSettings | undefined): Promise<SandboxSupport> {
  const { platform } = deps;
  const claude = runtime.command;
  const now = deps.now ?? Date.now();
  const kept = await readFile(file, "utf8").then(
    (text) => JSON.parse(text) as KeptReadiness,
    () => undefined,
  );
  const same = kept !== undefined && kept.check === SANDBOX_CHECK && kept.platform === platform && kept.claude === claude && isDeepStrictEqual(kept.localModel, localModel);
  if (same && now - kept.at <= (localModel !== undefined && !kept.support.ok ? LOCAL_MODEL_RETRY_MS : SANDBOX_CACHE_MS)) return kept.support;
  const support = await runtime.security.sandboxReadiness(platform, deps.run);
  await ensurePrivateDir(deps.paths.cacheDir);
  const next: KeptReadiness = { at: now, check: SANDBOX_CHECK, platform, claude, ...(localModel !== undefined ? { localModel } : {}), support };
  await writeFileAtomic(file, JSON.stringify(next));
  return support;
}

/** Whether the runtime asks a server on this machine: `local-pi` always does, a `codex` one with `localModel`. */
const asksServerHere = (entry: RuntimeEntry): boolean => entry.kind === "local-pi" || (entry.kind === "codex" && entry.localModel !== undefined);

/**
 * One `runtime <id>` check per runtime in use, in `runtimesInUse` order, then
 * one per local runtime nothing uses. The probes run at once, each runtime's
 * once, and share one read and one write of the cache, so two runtimes never
 * drop each other's entry. A local runtime nothing uses, or only `klyro local-ask` may call, is
 * for information: a server the owner stopped needs nothing from them.
 */
function runtimeChecks(deps: DoctorDeps, config: KlyroConfig): Array<Promise<CheckResult>> {
  const used = runtimesInUse(config);
  const unused = Object.entries(runtimeEntries(config)).flatMap(([id, entry]) => (asksServerHere(entry) && !used.includes(id) ? [id] : []));
  const ids = [...used, ...unused];
  const probes = probeRuntimes(probeDeps(deps), config, ids);
  return ids.map((id) =>
    guard(`runtime ${id}`, async () => {
      const runtime = resolveRuntime(config, id, probedRuntimeDeps(probeDeps(deps)));
      const probe = (await probes).get(id);
      if (probe === undefined) throw new Error("the probe did not run");
      if (probe.status === "rejected") throw probe.reason;
      const needs = sessionNeeds(config, runtime);
      const result = runtimeResult(runtime, probe.value, needs);
      if (!used.includes(id)) return { status: "ok", detail: `${unusedText(runtime)}; ${result.detail}` };
      const refusals = roleRefusals(config, runtime);
      const sessions = checksSessions(probe.value, needs) ? await sessionResults(runtime, probe.value, deps.paths.stateDir) : [];
      const own = ownTooOldLeftOut(runtime, probe.value, needs) ? [] : [result];
      if (refusals.length > 0) {
        const links = result.fixes?.filter((fix) => fix.kind === "page") ?? [];
        return joined([...own.map(({ status, detail }) => ({ status, detail, fixes: links })), ...refusals.map((detail) => ({ status: "fail" as const, detail }))], sessions);
      }
      if (result.status !== "ok") return joined(own, sessions);
      // Each check only for what uses the runtime: the blind pick's asks, a bound helper's runs.
      const checks = [
        ...(blindPickRuntime(config) === id ? [runtime.askIsolation?.(deps.run, deps.env, deps.paths)] : []),
        ...(boundHelperRuntimes(config).includes(id) ? [runtime.helperIsolation?.(deps.run, deps.env, deps.paths)] : []),
      ];
      const isolations = (await Promise.all(checks)).filter((isolation) => isolation !== undefined);
      return joined([result, ...isolations], sessions);
    }),
  );
}

type Result = Omit<CheckResult, "name">;

/** Several results as one: the worst status, every text and every fix. What the sessions need goes on in the same sentence, since some of it starts in lower case. */
function joined(runtime: readonly Result[], sessions: readonly Result[]): Result {
  const results = [...runtime, ...sessions];
  const status = (["fail", "warn"] as const).find((worse) => results.some((result) => result.status === worse)) ?? "ok";
  const fixes = results.flatMap((result) => result.fixes ?? []);
  return { status, detail: [...(runtime.length > 0 ? [runtime.map((result) => result.detail).join(". ")] : []), ...sessions.map((result) => result.detail)].join("; "), ...(fixes.length > 0 ? { fixes } : {}) };
}

/** What a runtime's sessions need of their own: a new enough version, and their sign-in, looked at on every run. */
async function sessionResults(runtime: KnownRuntime, probe: RuntimeProbe, stateDir: string): Promise<Result[]> {
  const results: Result[] = [];
  const tooOld = tooOldForSessions(runtime, probe);
  if (tooOld !== undefined) results.push({ status: "fail", detail: tooOld });
  const signIn = await runtime.sessionSignIn?.(stateDir);
  if (signIn === undefined) return results;
  if (signIn.signedIn === null) results.push({ status: "warn", detail: sessionsUnknownText(runtime, signIn.code) });
  else if (signIn.signedIn) results.push({ status: "ok", detail: "Klyro's sessions are signed in" });
  else {
    results.push({ status: "fail", detail: sessionsSignedOutText(runtime), fixes: [signInLink(runtime, true)] });
  }
  return results;
}

/**
 * One runtime: installed, signed in where it has a sign-in, new enough and
 * able to answer (SPEC "AI runtime", Probe). The first matching row wins; signed out outranks too old.
 * A sign-in only its sessions would not use is neither judged nor named.
 */
function runtimeResult(runtime: KnownRuntime, read: RuntimeProbe, needs: SessionNeeds): Result {
  const verdict = runtimeVerdict(runtime, judgedProbe(read, needs));
  const detail = probeText(runtime, read, needs);
  switch (verdict.kind) {
    case "missing":
      return { status: "fail", detail: missingTextWithHint(runtime), ...commandLink(runtime) };
    case "signed-out":
      return { status: "fail", detail, fixes: [signInLink(runtime, false)] };
    case "not-ready":
      return { status: "fail", detail };
    case "too-old":
    case "version-unknown":
    case "cannot-say":
      return { status: "warn", detail };
    case "ok":
      return { status: "ok", detail };
  }
}

/** The link to a runtime's card in Settings, which leads to the page that signs it in, or Klyro's own sessions on it, with the command that does the same in a terminal. */
function signInLink({ id, displayName }: KnownRuntime, sessions: boolean): CheckFix {
  const label = `Sign in ${sessions ? `Klyro's ${displayName} sessions` : `to ${displayName}`} in Settings`;
  return { kind: "page", page: "/settings", setting: `runtimes.${id}.command`, label, command: adminCommand({ id: "runtime-sign-in", runtime: id, sessions }) };
}

/** The link to the setting that names a runtime's program; none for a kind that has no such setting. */
function commandLink(runtime: KnownRuntime): Pick<CheckResult, "fixes"> {
  return runtime.kind === "local-pi" ? {} : { fixes: [settingLink(`runtimes.${runtime.id}.command`)] };
}

/** Branch protection results are read again after this long; rules change rarely and doctor runs often. */
export const PROTECTION_CACHE_MS = 6 * 60 * 60_000;
/** A failed read is tried again after this long. */
export const PROTECTION_RETRY_MS = 30 * 60_000;

interface ProtectionCache {
  readonly repos: Record<string, { readonly at: number; readonly result?: BranchProtection; readonly error?: string }>;
}

/** The rules missing from Klyro's bar: a PR, at least one approval, and at least one required check. */
export function ruleGaps(p: BranchProtection): string[] {
  const gaps: string[] = [];
  if (!p.requiresPullRequest) gaps.push("no rule requires a pull request");
  else if (p.approvals < 1) gaps.push("pull requests need no approval");
  if (p.statusChecks < 1) gaps.push("no status check is required");
  return gaps;
}

/**
 * What the token lacks on one repo: the `repo` scope (`public_repo` is enough
 * for a public repo), checked only for a classic token, then push access.
 */
export function tokenGaps(access: TokenAccess): string[] {
  const gaps: string[] = [];
  const { scopes } = access;
  if (scopes !== undefined && !scopes.includes("repo") && !(!access.private && scopes.includes("public_repo"))) gaps.push("token lacks the repo scope");
  if (!access.push) gaps.push("no push access");
  return gaps;
}

/** Who can skip the rules, each as a gap. */
export function bypassGaps(p: BranchProtection): string[] {
  return (p.bypass ?? []).map((who) => `${who} can bypass it`);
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
    let credentials;
    try {
      credentials = await obtainCredentials(deps.env, deps.run, { ...deps.github, maxRetryAfterSeconds: 0, onWarn: () => {}, budget: budgetTarget(deps.paths.stateDir, deps.env, doctorClock(deps)), outgoing: undefined });
    } catch (error) {
      return { status: "warn", detail: `not checked: ${error instanceof SignInTimeoutError ? error.message : "no GitHub token"}` };
    }
    const host = createCodeHosts(credentials.client).github;
    for (const repo of stale) {
      const [owner = "", name = ""] = repo.split("/");
      try {
        cache.repos[repo] = { at: now, result: await host.branchProtection(owner, name) };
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

/**
 * `<cacheDir>/checks-app.json`: only ids, a slug, booleans, states, times and
 * cleaned error lines; never the key, a JWT or a token. `keyStamp` is the key
 * file's inode, size, mtime and ctime, so a replaced key is read again at once.
 * The App entry's `refused` is GitHub refusing the key itself (401).
 */
const checksAppCacheSchema = z.object({
  appId: z.number(),
  keyStamp: z.string(),
  app: z
    .object({
      at: z.number(),
      slug: z.string().optional(),
      checksWrite: z.boolean().optional(),
      refused: z.string().optional(),
      error: z.string().optional(),
    })
    .optional(),
  repos: z.record(
    z.string(),
    z.object({
      at: z.number(),
      state: z.enum(["installed", "suspended", "no-checks-write", "not-installed"] satisfies readonly InstallationState[]).optional(),
      error: z.string().optional(),
    }),
  ),
});

type ChecksAppCache = z.infer<typeof checksAppCacheSchema>;

/** The cache file as read, or undefined when it is missing, unparsable or does not match its schema. */
async function readChecksAppCache(file: string): Promise<ChecksAppCache | undefined> {
  try {
    const parsed = checksAppCacheSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Stale when missing, past PROTECTION_CACHE_MS, or past PROTECTION_RETRY_MS after a failed read. */
const checksAppStale = (entry: { at: number; refused?: string | undefined; error?: string | undefined } | undefined, now: number): boolean =>
  entry === undefined || now - entry.at > (entry.refused !== undefined || entry.error !== undefined ? PROTECTION_RETRY_MS : PROTECTION_CACHE_MS);

const INSTALLATION_PROBLEMS: Record<Exclude<InstallationState, "installed" | "not-installed">, string> = {
  suspended: "the App's installation is suspended",
  "no-checks-write": "its installation lacks Checks: Read and write",
};

/**
 * Checks the owner's Klyro GitHub App (`github.checksApp.id`) the quality
 * gate posts check runs with: that its key is there and readable, that GitHub
 * takes it, that the App has Checks: Read and write, and that it is installed
 * with that permission on every track repo. It signs in only as the App, with
 * a JWT, and takes no installation token. Results are kept in
 * `<cacheDir>/checks-app.json` like branch protection's, and dropped when the
 * id or the key file changes. The key, the JWT and any token are never
 * stored, printed or put in a detail.
 */
async function checkChecksApp(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  let config;
  try {
    config = (await loadConfig(deps.paths.configFile)).config;
  } catch (error) {
    if (error instanceof ConfigError) return { status: "warn", detail: "not checked: the config cannot be read" };
    throw error;
  }
  const id = config.github.checksApp.id;
  const keyPath = join(deps.paths.configDir, APP_KEY_FILE);
  const keyThere = await lstat(keyPath).then(
    () => true,
    (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
  );
  if (id === null) {
    if (!keyThere) return { status: "ok", detail: "not set up: no github.checksApp.id and no key; only your own statuses count" };
    return {
      status: "warn",
      detail: `${keyPath} is there but github.checksApp.id is not set; set it to your App's id with klyro config set github.checksApp.id <id> or on the Settings page, or move the key out of the config folder`,
      fixes: [settingLink("github.checksApp.id")],
    };
  }
  const problem = appKeyProblem(config);
  if (problem !== undefined) return { status: "fail", detail: problem };
  let key;
  try {
    key = await readAppKey(deps.paths.configDir);
  } catch (error) {
    return { status: "fail", detail: (error as Error).message };
  }
  const info = await lstat(keyPath);
  const keyStamp = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  const file = join(deps.paths.cacheDir, "checks-app.json");
  const read = await readChecksAppCache(file);
  const cache: ChecksAppCache = read !== undefined && read.appId === id && read.keyStamp === keyStamp ? read : { appId: id, keyStamp, repos: {} };
  const now = deps.now ?? Date.now();
  const github = { ...deps.github, maxRetryAfterSeconds: 0, onWarn: () => {} };
  const input = { appId: id, key, now: Math.floor(now / 1000), github };
  let changed = false;
  if (checksAppStale(cache.app, now)) {
    changed = true;
    try {
      const app = await readApp(input);
      cache.app = { at: now, slug: app.slug, checksWrite: app.checksWrite };
    } catch (error) {
      const message = (error as Error).message;
      cache.app = isAppCallError(error) && error.status === 401 ? { at: now, refused: message } : { at: now, error: message };
    }
  }
  const repos = await trackRepos(deps);
  for (const repo of Object.keys(cache.repos)) {
    if (!repos.includes(repo)) {
      delete cache.repos[repo];
      changed = true;
    }
  }
  if (cache.app?.refused === undefined) {
    for (const repo of repos) {
      if (!checksAppStale(cache.repos[repo], now)) continue;
      changed = true;
      const [owner = "", name = ""] = repo.split("/");
      try {
        cache.repos[repo] = { at: now, state: await readInstallation({ ...input, repo: { owner, repo: name } }) };
      } catch (error) {
        cache.repos[repo] = { at: now, error: (error as Error).message };
      }
    }
  }
  if (changed) {
    await ensurePrivateDir(deps.paths.cacheDir);
    await writeFileAtomic(file, JSON.stringify(cache));
  }
  const app = cache.app;
  if (app?.refused !== undefined) {
    return {
      status: "fail",
      detail: `${app.refused}; the App key was refused: check github.checksApp.id is your App's id, and that the key in ${keyPath} is one of its current private keys`,
      fixes: [settingLink("github.checksApp.id")],
    };
  }
  if (app?.error !== undefined) return { status: "warn", detail: `not checked: ${app.error}` };
  const slug = app?.slug ?? "";
  if (app?.checksWrite !== true) {
    return { status: "fail", detail: `App ${slug} does not have Checks: Read and write; give it that permission on GitHub, then accept it on each installation` };
  }
  const failed: string[] = [];
  const unread: string[] = [];
  const installed: string[] = [];
  // The App is optional per repo: a repo without it keeps the owner's statuses, so it is no problem.
  const statusesOnly: string[] = [];
  for (const repo of repos) {
    const entry = cache.repos[repo];
    if (entry?.state === "installed") installed.push(repo);
    else if (entry?.state === "not-installed") statusesOnly.push(repo);
    else if (entry?.state !== undefined) failed.push(`${repo}: ${INSTALLATION_PROBLEMS[entry.state]}`);
    else if (entry?.error !== undefined) unread.push(`${repo}: not checked (${entry.error})`);
  }
  if (failed.length > 0) return { status: "fail", detail: failed.join("; ") };
  if (unread.length > 0) return { status: "warn", detail: unread.join("; ") };
  const where = installed.length > 0 ? `installed with checks: write on ${installed.join(", ")}` : statusesOnly.length > 0 ? "installed on no track repo" : "installed on no track repo yet";
  const rest = statusesOnly.length > 0 ? `; not installed on ${statusesOnly.join(", ")}, which keep your own statuses` : "";
  return { status: "ok", detail: `App ${slug} (id ${id}) signs in, ${where}${rest}` };
}

/**
 * A link to the setting that fixes a check. The terminal prints `command` as one to run: the change itself only where
 * one value is right and tightens a check, else the setting's help, so that no fix offers a command that loosens one.
 */
function settingLink(key: string, command = `klyro config explain ${key}`): CheckFix {
  return { kind: "page", page: "/settings", setting: key, label: `Open "${settingHelp(key)?.title ?? key}" in Settings`, command };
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
  const entries = await trackRegistry(deps.paths).list();
  const cache = createReadCache(deps.paths.cacheDir, systemClock);
  const repos = new Set<string>();
  const add = (owner: string, repo: string) => repos.add(`${owner}/${repo}`.toLowerCase());
  for (const entry of entries) {
    repos.add(ticketRepoKey(entry.ref));
    if (!traitsFor(entry.ref.provider).cachesTracks) continue;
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

/** Doctor's clock: its fixed `now` when a test sets one, so recorded lines and the budget check agree. */
function doctorClock(deps: DoctorDeps): { now(): number } {
  return { now: () => deps.now ?? Date.now() };
}

/** Below this share of its limit, a resource's budget left is a warning. */
const BUDGET_LOW_SHARE = 0.2;

/** The GitHub budget record's last hour (src/github/budget.ts): budget left, calls and the top callers. */
async function checkGitHubBudget(deps: DoctorDeps): Promise<Omit<CheckResult, "name">> {
  const now = deps.now ?? Date.now();
  pruneBudget(deps.paths.stateDir, now);
  const view = await readBudget(deps.paths.stateDir, now);
  if (view.problem !== undefined) return { status: "warn", detail: safeText(view.problem) };
  if (view.calls === 0) return { status: "ok", detail: "no GitHub calls recorded in the last hour" };
  return budgetResult(view, now);
}

/** The budget check's status and detail for a view with calls. */
export function budgetResult(view: BudgetView, now: number): Omit<CheckResult, "name"> {
  const parts: string[] = [];
  let low = false;
  for (const resource of ["graphql", "core"]) {
    const budget = view.resources.get(resource);
    if (budget === undefined) continue;
    const resetMs = budget.reset * 1000;
    if (resetMs > now) {
      const at = new Date(resetMs).toISOString().slice(11, 16);
      parts.push(`${resource} ${budget.remaining}/${budget.limit} left, resets ${at} UTC`);
      if (budget.remaining < budget.limit * BUDGET_LOW_SHARE) low = true;
    } else {
      parts.push(`${resource} reset since its last call`);
    }
  }
  parts.push(`last hour: ${view.calls} call${view.calls === 1 ? "" : "s"}`);
  if (view.callers.length > 0) {
    parts.push(`top: ${view.callers.map((c) => `${safeText(c.cmd)}${c.session !== undefined ? ` @ ${safeText(c.session)}` : ""} ${c.calls}`).join(", ")}`);
  }
  return { status: low ? "warn" : "ok", detail: parts.join("; ") };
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
