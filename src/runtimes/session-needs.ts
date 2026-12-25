/**
 * What the sessions of a runtime need beside its probe, for `klyro doctor`
 * and the setup wizard: some runtimes sign their sessions in elsewhere than
 * the owner's own CLI, and need a newer version for them.
 */
import type { KlyroConfig } from "../config.js";
import { roleRefusal } from "./capabilities.js";
import { boundHelperRuntimes } from "./catalog.js";
import { SESSION_ROLES } from "./choices.js";
import { blindPickRuntime, type KnownRuntime, resolveRuntime, roleRuntime, runtimesInUse } from "./index.js";
import type { AgentRuntime, RuntimeProbe } from "./types.js";
import { versionBelow } from "./verdict.js";

export interface SessionNeeds {
  /** A session role may run on the runtime, and its sessions have a sign-in of their own to check. */
  readonly sessionCheck: boolean;
  /** Nothing uses the sign-in `probe` reads, so what it says about it does not count. */
  readonly ownSignInLeftOut: boolean;
}

export function sessionNeeds(config: KlyroConfig, runtime: KnownRuntime): SessionNeeds {
  const { id } = runtime;
  const runs = SESSION_ROLES.some((role) => roleRuntime(config, role) === id && roleRefusal(role, runtime, config) === undefined);
  const sessionCheck = runtime.sessionSignIn !== undefined && runs;
  return { sessionCheck, ownSignInLeftOut: sessionCheck && blindPickRuntime(config) !== id && !boundHelperRuntimes(config).includes(id) };
}

/** A runtime in use, with what its sessions need. */
export interface RuntimeInUse extends SessionNeeds {
  readonly runtime: KnownRuntime;
}

/** Every runtime in use (`runtimesInUse`), as the setup wizard checks them. */
export function runtimesWithNeeds(config: KlyroConfig): RuntimeInUse[] {
  return runtimesInUse(config).map((id) => {
    const runtime = resolveRuntime(config, id);
    return { runtime, ...sessionNeeds(config, runtime) };
  });
}

/** Whether to look at the sessions' version and sign-in now: without the runtime's program, the owner could not run the command that signs them in. */
export const checksSessions = ({ installed }: RuntimeProbe, { sessionCheck }: Pick<SessionNeeds, "sessionCheck">): boolean => sessionCheck && installed;

/** The probe as `runtimeVerdict` may judge it: a sign-in that is left out raises nothing. */
export const judgedProbe = (probe: RuntimeProbe, { ownSignInLeftOut }: Pick<SessionNeeds, "ownSignInLeftOut">): RuntimeProbe =>
  ownSignInLeftOut ? { ...probe, signedIn: true } : probe;

/** Why the installed version is too old for sessions; undefined when it is not, or cannot be read. */
export function tooOldForSessions(runtime: Pick<AgentRuntime, "displayName" | "minSessionVersion">, { version }: RuntimeProbe): string | undefined {
  const { displayName, minSessionVersion } = runtime;
  if (version === null || minSessionVersion === undefined || !versionBelow(version, minSessionVersion)) return undefined;
  return `${displayName} ${version} is too old for sessions: Klyro needs ${minSessionVersion} or newer`;
}

/**
 * Whether the runtime's own "too old" is left unsaid: only sessions use the
 * runtime, and `tooOldForSessions` already says that they need a newer one still.
 */
export const ownTooOldLeftOut = (runtime: Pick<AgentRuntime, "displayName" | "minSessionVersion">, probe: RuntimeProbe, { ownSignInLeftOut }: Pick<SessionNeeds, "ownSignInLeftOut">): boolean =>
  ownSignInLeftOut && probe.versionOk === false && tooOldForSessions(runtime, probe) !== undefined;

export const sessionsSignedOutText = ({ displayName }: Pick<AgentRuntime, "displayName">): string => `Klyro's ${displayName} sessions are not signed in`;

export const sessionsUnknownText = ({ displayName }: Pick<AgentRuntime, "displayName">, code: string): string =>
  `could not tell whether Klyro's ${displayName} sessions are signed in (${code})`;
