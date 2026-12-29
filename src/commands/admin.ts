import { fileURLToPath } from "node:url";
import { realAfter, systemClock } from "../clock.js";
import { loadConfig } from "../config.js";
import { type ContextDeps, clerkStateStore, enrollmentStore, findingStore, identityStore, linearConnection, linearKeyService, memoryStore, registeredTracks, remoteKeyStore, runtimeStatusDeps, serveRecordStore, settingsService, trackRegistry } from "../context.js";
import type { PasskeyStore } from "../decisions/passkey.js";
import { FrictionLog } from "../friction.js";
import { budgetTarget } from "../github/budget.js";
import { obtainCredentials } from "../github/codehost.js";
import { githubSignIn } from "../github/sign-in.js";
import { readJanitorState } from "../janitor/janitor.js";
import { detectPlatform } from "../platform/index.js";
import { createReadCache } from "../tracker/registry.js";
import { runtimeStatuses } from "../runtimes/status.js";
import { Tailscale } from "../remote/tailscale.js";
import { AdminService } from "../web/admin.js";
import type { WebViews } from "../web/views.js";
import { scorecardIfDue, snapshotIfDue, triageNow, triageState } from "./extras.js";
import { janitorRun, janitorStatusLines } from "./janitor.js";

/** How far back the Improve page reads what the triage spent: transcripts can be large. */
const USAGE_DAYS = 30;

/**
 * The service behind the Health and Improve pages and the admin sections of
 * Settings, for `klyro inbox serve`. Each action is the function its
 * `klyro` command runs, so the page and the terminal never drift.
 */
export function createAdminService(deps: ContextDeps, views: Pick<WebViews, "checks">, passkeys: PasskeyStore, log?: (line: string) => void): AdminService {
  const clock = deps.clock ?? systemClock;
  const config = async () => (await loadConfig(deps.paths.configFile)).config;
  const friction = new FrictionLog({ stateDir: deps.paths.stateDir, clock });
  const bin = fileURLToPath(new URL("../bin.js", import.meta.url));
  return new AdminService({
    clock,
    configFile: deps.paths.configFile,
    stateDir: deps.paths.stateDir,
    health: (refresh) => views.checks(refresh),
    runtimes: (current, force) => runtimeStatuses(runtimeStatusDeps(deps), current, { force }),
    codeHost: () =>
      githubSignIn({
        env: deps.env,
        run: deps.run,
        credentials: () => obtainCredentials(deps.env, deps.run, { ...deps.github, maxRetryAfterSeconds: 0, onWarn: () => {}, budget: budgetTarget(deps.paths.stateDir, deps.env, clock), outgoing: undefined }),
        after: realAfter,
      }),
    actions: {
      "janitor-run": async () => (await janitorRun(deps, false)).lines,
      "janitor-dry-run": async () => (await janitorRun(deps, true)).lines,
      "janitor-status": async () => janitorStatusLines(await readJanitorState(deps.paths.stateDir)),
      snapshot: async () => [await snapshotIfDue(deps, false)],
      triage: () => triageNow(deps, { resume: false, ifDue: false }),
      "triage-resume": () => triageNow(deps, { resume: true, ifDue: false }),
      scorecard: async () => [(await scorecardIfDue(deps, false)).line],
    },
    launch: (args, log) => detectPlatform({ platform: process.platform, run: deps.run, paths: deps.paths, env: deps.env }).detach([process.execPath, bin, ...args], { log }),
    friction: () => friction.read(),
    clerkState: () => clerkStateStore(deps).read(),
    findings: findingStore(deps),
    registry: trackRegistry(deps.paths),
    triage: async () => {
      const { selfImprovement } = await config();
      return triageState(deps, selfImprovement.triageStopAfter, { usageSince: clock.now() - USAGE_DAYS * 24 * 60 * 60_000 });
    },
    remote: { tailscale: new Tailscale(deps.run), records: serveRecordStore(deps), settings: settingsService(deps), config, clock },
    remoteKeys: remoteKeyStore(deps),
    identity: identityStore(deps, log),
    enrollment: enrollmentStore(deps),
    linearKey: linearKeyService(deps),
    linearConnection: linearConnection(deps),
    linearTracks: registeredTracks(deps.paths),
    passkeys,
    cache: createReadCache(deps.paths.cacheDir, clock),
    memory: memoryStore(deps),
  });
}
