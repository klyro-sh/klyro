import type { AgentRuntime, RuntimeProbe } from "./types.js";

/**
 * What a probe says about a runtime, in the one order doctor and the setup
 * wizard both check it (klyro-sh/klyro#263): not installed, signed out, too
 * old, a version it cannot read, a sign-in it cannot tell, else ok. Each
 * caller words the verdict for its own output.
 */
export type RuntimeVerdict =
  | { readonly kind: "missing" }
  | { readonly kind: "signed-out"; readonly signIn: readonly string[] }
  | { readonly kind: "too-old" }
  | { readonly kind: "version-unknown"; readonly signInUnknown: boolean }
  | { readonly kind: "cannot-say" }
  | { readonly kind: "ok" };

/** The first verdict that applies; `signIn` is the argv that signs the owner in: the command, then its sign-in arguments. */
export function runtimeVerdict(runtime: Pick<AgentRuntime, "command" | "signInArgs">, probe: RuntimeProbe): RuntimeVerdict {
  if (!probe.installed) return { kind: "missing" };
  if (probe.signedIn === false) return { kind: "signed-out", signIn: [runtime.command, ...runtime.signInArgs] };
  if (probe.versionOk === false) return { kind: "too-old" };
  if (probe.versionOk === null) return { kind: "version-unknown", signInUnknown: probe.signedIn === null };
  if (probe.signedIn === null) return { kind: "cannot-say" };
  return { kind: "ok" };
}

/** The parsed version as owner-facing text, or `(version unknown)`. */
export const versionText = (probe: RuntimeProbe): string => probe.version ?? "(version unknown)";

/** The requirement as owner-facing text. */
export const requirementText = (probe: RuntimeProbe): string => probe.requirement ?? "new enough for Klyro";
