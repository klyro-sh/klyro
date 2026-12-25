import type { AgentRuntime, RuntimeProbe } from "./types.js";

/**
 * What a probe says about a runtime, in the one order doctor and the setup
 * wizard both check it (klyro-sh/klyro#263): not installed, signed out, too
 * old, unable to answer now, a version it cannot read, a sign-in it cannot
 * tell, else ok. A runtime with no sign-in is ok without one. Each
 * caller words the verdict for its own output.
 */
export type RuntimeVerdict =
  | { readonly kind: "missing" }
  | { readonly kind: "signed-out"; readonly signIn: readonly string[] }
  | { readonly kind: "too-old" }
  | { readonly kind: "not-ready"; readonly problem: string }
  | { readonly kind: "version-unknown"; readonly signInUnknown: boolean }
  | { readonly kind: "cannot-say" }
  | { readonly kind: "ok" };

/** The first verdict that applies; `signIn` is the argv that signs the owner in: the command, then its sign-in arguments. */
export function runtimeVerdict(runtime: Pick<AgentRuntime, "command" | "signInArgs">, probe: RuntimeProbe): RuntimeVerdict {
  if (!probe.installed) return { kind: "missing" };
  const { signInArgs } = runtime;
  if (probe.signedIn === false && signInArgs !== null) return { kind: "signed-out", signIn: [runtime.command, ...signInArgs] };
  if (probe.versionOk === false) return { kind: "too-old" };
  if (probe.problem !== undefined) return { kind: "not-ready", problem: probe.problem };
  const signInUnknown = probe.signedIn === null && signInArgs !== null;
  if (probe.versionOk === null) return { kind: "version-unknown", signInUnknown };
  if (signInUnknown) return { kind: "cannot-say" };
  return { kind: "ok" };
}

/**
 * Whether `version`, such as `1.2.3` or `1.2.3-alpha.1`, is older than
 * `minimum`, an `x.y.z`. A prerelease of the minimum itself is older: it may
 * lack what the minimum has.
 */
export function versionBelow(version: string, minimum: string): boolean {
  const [release = version] = version.split("-", 1);
  const order = release.localeCompare(minimum, "en", { numeric: true });
  return order < 0 || (order === 0 && release !== version);
}

/** The parsed version as owner-facing text, or `(version unknown)`. */
export const versionText = (probe: RuntimeProbe): string => probe.version ?? "(version unknown)";

/** The requirement as owner-facing text. */
export const requirementText = (probe: RuntimeProbe): string => probe.requirement ?? "new enough for Klyro";
