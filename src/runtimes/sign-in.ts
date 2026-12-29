/**
 * How the owner signs a configured runtime in, built in one place (SPEC "AI
 * runtime", Probe): the plan comes from the saved config, the runtime and
 * Klyro's state folder alone. Nothing the caller passes becomes a part of it.
 */
import { type KlyroConfig, runtimeEntries } from "../config.js";
import type { Runner } from "../exec.js";
import type { Env, KlyroPaths } from "../paths.js";
import { Refusal } from "../refusal.js";
import { safeText } from "../text.js";
import { type KnownRuntime, resolveRuntime, type RuntimeProbe } from "./index.js";
import { sessionsUnknownText } from "./session-needs.js";
import { COULD_NOT_CHECK, missingTextWithHint } from "./status.js";

/** `own`: the owner's own sign-in, which asks and helpers use. `sessions`: the one of Klyro's own sessions, where they have one. */
export type SignInFor = "own" | "sessions";

export interface SignInPlan {
  readonly program: string;
  readonly args: readonly string[];
  /** The variables to set, beside the owner's environment. */
  readonly env: Readonly<Record<string, string>>;
  /** The folder to make first, for the owner alone; null when there is none. */
  readonly folder: string | null;
  /** For the owner, safe to print. */
  readonly sentence: string;
}

export interface SignInDeps {
  readonly run: Runner;
  readonly env: Env;
  readonly paths: Pick<KlyroPaths, "stateDir">;
}

/** Why nobody signs in to a runtime without `signInArgs`. */
export const noSignInText = ({ displayName, id, runsLocalModel }: Pick<KnownRuntime, "displayName" | "id" | "runsLocalModel">): string =>
  `${displayName} (${id}) ${runsLocalModel !== undefined ? "needs no sign-in: it runs a model on this machine" : "has no sign-in"}`;

/** What to start so that the owner signs `id` in. Throws a `Refusal`, with nothing started or made, when there is no such sign-in or it could not work. */
export async function signInPlan(deps: SignInDeps, config: KlyroConfig, id: string, which: SignInFor): Promise<SignInPlan> {
  const entries = runtimeEntries(config);
  if (!Object.hasOwn(entries, id)) {
    throw new Refusal(`${safeText(JSON.stringify(id))} is not a configured runtime; configured: ${Object.keys(entries).join(", ")}`);
  }
  const runtime = resolveRuntime(config, id);
  const { command: program, displayName, signInArgs: args } = runtime;
  if (args === null) throw new Refusal(noSignInText(runtime));
  const place = which === "sessions" ? await sessionsPlace(runtime, deps.paths.stateDir) : ownPlace(runtime, deps);
  await requireProgram(runtime, deps.run);
  return { program, args, ...place };
}

type Place = Pick<SignInPlan, "env" | "folder" | "sentence">;

function ownPlace(runtime: KnownRuntime, { env, paths }: SignInDeps): Place {
  const note = runtime.refuseOrNoteOwnSignIn?.(env, paths.stateDir);
  return { env: {}, folder: null, sentence: `This signs you in to ${runtime.displayName}.${note === undefined ? "" : ` ${note}`}` };
}

async function sessionsPlace(runtime: KnownRuntime, stateDir: string): Promise<Place> {
  const { displayName, id } = runtime;
  const signIn = await runtime.sessionSignIn?.(stateDir);
  const place = runtime.sessionSignInPlace?.(stateDir);
  if (signIn === undefined || place === undefined) {
    throw new Refusal(`${displayName} (${id}) has no separate sign-in for Klyro's sessions: they use your own. Leave out --sessions`);
  }
  if (signIn.signedIn === null) {
    throw new Refusal(`Klyro ${sessionsUnknownText(runtime, signIn.code)}. Look at ${safeText(place.folder)}: remove a link, or anything else that stands in the place of the folder or of the sign-in file in it, then try again`);
  }
  return { ...place, sentence: `This signs Klyro's own ${displayName} sessions in, apart from your own sign-in.` };
}

/** Asks the program itself, never the kept probe. */
async function requireProgram(runtime: KnownRuntime, run: Runner): Promise<void> {
  let probe: RuntimeProbe;
  try {
    probe = await runtime.probe(run);
  } catch {
    // The error may quote the program.
    throw new Refusal(COULD_NOT_CHECK);
  }
  if (!probe.installed) throw new Refusal(missingTextWithHint(runtime));
}
