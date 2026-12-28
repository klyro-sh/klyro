/**
 * What the owner sees of every configured runtime (SPEC "AI runtime", Probe):
 * `klyro runtime list` prints it, and `klyro doctor` uses the same texts.
 */
import { type KlyroConfig, runtimeEntries } from "../config.js";
import type { KlyroPaths } from "../paths.js";
import { safeText } from "../text.js";
import { roleRefusal } from "./capabilities.js";
import { STARTED_ROLES } from "./choices.js";
import { type AgentRuntime, type KnownRuntime, requirementText, resolveRuntime, roleRuntime, type RuntimeKind, type RuntimeProbe, runtimesInUse, type RuntimeVerdict, runtimeVerdict, versionText } from "./index.js";
import { type ProbeDeps, probeRuntimes } from "./probes.js";
import { checksSessions, judgedProbe, ownTooOldLeftOut, type SessionNeeds, sessionNeeds, sessionsSignedOutText, sessionsUnknownText, tooOldForSessions } from "./session-needs.js";

/** What Klyro says of a runtime whose probe threw. The error may quote the program, so its text is never shown. */
export const COULD_NOT_CHECK = "Klyro could not check it";

/** What starts the text of a `local-pi` runtime nothing uses. */
const LOCAL_ASK_ONLY = "only `klyro local-ask` uses it";

/** What starts the text of a runtime nothing uses. */
export const unusedText = ({ kind }: Pick<KnownRuntime, "kind">): string => (kind === "local-pi" ? LOCAL_ASK_ONLY : "nothing uses it");

/** Why a runtime whose program is missing cannot be used. */
const missingText = ({ command, displayName }: Pick<AgentRuntime, "command" | "displayName">): string =>
  `${safeText(command)} not found or not working (${displayName})`;

/** The same, and where to get the program. */
export const missingTextWithHint = (runtime: Pick<AgentRuntime, "command" | "displayName" | "installHint">): string =>
  `${missingText(runtime)}; ${runtime.installHint}`;

/** The first thing the probe says about the runtime, in one sentence, without the install hint of a missing one. A sign-in that only its sessions would not use is neither judged nor named. */
export function probeText(runtime: KnownRuntime, read: RuntimeProbe, needs: SessionNeeds): string {
  const probe = judgedProbe(read, needs);
  const name = runtime.displayName;
  const version = versionText(probe);
  const verdict = runtimeVerdict(runtime, probe);
  switch (verdict.kind) {
    case "missing":
      return missingText(runtime);
    case "signed-out":
      return `${name} (${safeText(runtime.command)}) ${version} is not signed in`;
    case "too-old":
      return `${name} ${version} is too old: Klyro needs ${requirementText(probe)}`;
    case "not-ready":
      return `${name} ${version} is not ready: ${safeText(verdict.problem)}`;
    case "version-unknown":
      return `${name} ${version}; could not read its version, so could not tell whether it is ${requirementText(probe)}${verdict.signInUnknown ? "; could not tell whether it is signed in" : ""}`;
    case "cannot-say":
      return `${name} ${version}; could not tell whether it is signed in`;
    case "ok":
      return `${name} ${version}${runtime.signInArgs === null || needs.ownSignInLeftOut ? "" : ", signed in"}${probe.note === undefined ? "" : `; ${safeText(probe.note)}`}`;
  }
}

/** Why each session role Klyro can start that names the runtime may not run on it. */
export const roleRefusals = (config: KlyroConfig, runtime: KnownRuntime): string[] =>
  STARTED_ROLES.filter((role) => roleRuntime(config, role) === runtime.id).flatMap((role) => roleRefusal(role, runtime, config) ?? []);

/** A probe's verdict; `failed` when the probe threw; `unusable` when the verdict is `ok` but something that uses the runtime cannot. */
export type RuntimeState = RuntimeVerdict["kind"] | "failed" | "unusable";

/** Whether a sign-in is there; `none` for a runtime that has no sign-in. */
export type SignInState = "yes" | "no" | "unknown" | "none";

export interface RuntimeStatus {
  readonly id: string;
  readonly kind: RuntimeKind;
  readonly displayName: string;
  /** The program Klyro runs, as the config names it. */
  readonly program: string;
  readonly version: string | null;
  /** A role, the blind pick or a bound helper agent uses it. */
  readonly used: boolean;
  readonly state: RuntimeState;
  /** Safe to print, on one line. Without `installHint`. */
  readonly sentence: string;
  /** Where to get the program; only when it is missing. */
  readonly installHint?: string;
  /** Its own sign-in, as the program answers. */
  readonly signIn: SignInState;
  /** Only on a runtime whose sessions have a sign-in of their own: that one, and whether a session role runs there. */
  readonly sessions?: { readonly signIn: SignInState; readonly used: boolean };
}

export interface StatusDeps extends ProbeDeps {
  readonly paths: Pick<KlyroPaths, "cacheDir" | "stateDir">;
}

export interface StatusOptions {
  /** Asks every program again, whatever is kept. */
  readonly force?: boolean;
  /** Only these configured ids; every one without it. */
  readonly ids?: readonly string[];
}

/** One row per configured runtime, in the config's order, also for one nothing uses. A probe that throws fails its own row alone. */
export async function runtimeStatuses(deps: StatusDeps, config: KlyroConfig, { force = false, ids }: StatusOptions = {}): Promise<RuntimeStatus[]> {
  const wanted = Object.keys(runtimeEntries(config)).filter((id) => ids?.includes(id) ?? true);
  const used = runtimesInUse(config);
  const probes = await probeRuntimes(deps, config, wanted, { force });
  return Promise.all(
    wanted.map((id) => {
      const result = probes.get(id);
      return statusOf(config, resolveRuntime(config, id), result?.status === "fulfilled" ? result.value : undefined, used.includes(id), deps.paths.stateDir);
    }),
  );
}

const signInState = (signedIn: boolean | null | undefined): SignInState => (signedIn === true ? "yes" : signedIn === false ? "no" : "unknown");

async function statusOf(config: KlyroConfig, runtime: KnownRuntime, probe: RuntimeProbe | undefined, used: boolean, stateDir: string): Promise<RuntimeStatus> {
  const needs = sessionNeeds(config, runtime);
  const sessionSignIn = await runtime.sessionSignIn?.(stateDir);
  const refusals = roleRefusals(config, runtime);
  const sessionProblems: string[] = [];
  if (probe !== undefined && checksSessions(probe, needs)) {
    const tooOld = tooOldForSessions(runtime, probe);
    if (tooOld !== undefined) sessionProblems.push(tooOld);
    if (sessionSignIn?.signedIn === false) sessionProblems.push(sessionsSignedOutText(runtime));
    if (sessionSignIn?.signedIn === null) sessionProblems.push(sessionsUnknownText(runtime, sessionSignIn.code));
  }
  const verdict = probe === undefined ? "failed" : runtimeVerdict(runtime, judgedProbe(probe, needs)).kind;
  const own = probe === undefined ? [COULD_NOT_CHECK] : ownTooOldLeftOut(runtime, probe, needs) ? [] : [probeText(runtime, probe, needs)];
  const unused = used ? [] : [unusedText(runtime)];
  const runtimeText = [...own, ...refusals].join(". ");
  return {
    id: runtime.id,
    kind: runtime.kind,
    displayName: runtime.displayName,
    program: runtime.command,
    version: probe?.version ?? null,
    used,
    state: verdict === "ok" && refusals.length + sessionProblems.length > 0 ? "unusable" : verdict,
    sentence: [...unused, ...(runtimeText === "" ? [] : [runtimeText]), ...sessionProblems].join("; "),
    ...(verdict === "missing" ? { installHint: runtime.installHint } : {}),
    signIn: runtime.signInArgs === null ? "none" : signInState(probe?.signedIn),
    ...(sessionSignIn === undefined ? {} : { sessions: { signIn: signInState(sessionSignIn.signedIn), used: needs.sessionCheck } }),
  };
}

const SIGN_IN_WORDS: Readonly<Record<SignInState, string>> = { yes: "signed in", no: "not signed in", unknown: "could not tell", none: "none" };

/** A row as one line of the terminal, safe to print. */
export function statusLine(row: RuntimeStatus): string {
  const { sessions, installHint } = row;
  return [
    `${safeText(row.id)} (${row.displayName}, ${row.kind})`,
    row.state,
    `program ${safeText(row.program)}`,
    `version ${row.version === null ? "unknown" : safeText(row.version)}`,
    row.used ? "used" : "not used",
    `sign-in: ${SIGN_IN_WORDS[row.signIn]}`,
    ...(sessions === undefined ? [] : [`sessions' sign-in: ${sessions.used ? SIGN_IN_WORDS[sessions.signIn] : "not needed: no Klyro session runs on it"}`]),
    installHint === undefined ? row.sentence : `${row.sentence}; ${installHint}`,
  ].join("  ");
}
