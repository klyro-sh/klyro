/**
 * The row `runtimeStatuses` in status.ts gives for one configured runtime, and
 * its words. This file imports nothing of Node, so the browser bundle can use
 * it, through src/web/shared-runtime-status.ts.
 */
import type { RuntimeKind } from "./choices.js";

export const RUNTIME_STATES = ["ok", "missing", "signed-out", "too-old", "not-ready", "unusable", "failed", "version-unknown", "cannot-say"] as const;
/** A probe's verdict; `failed` when the probe threw; `unusable` when the verdict is `ok` but something that uses the runtime cannot. A type check in src/web/schemas-admin.ts keeps the verdicts equal to `RuntimeVerdict`'s. */
export type RuntimeState = (typeof RUNTIME_STATES)[number];

/** Whether a sign-in is there; `none` for a runtime that has no sign-in. */
export const SIGN_IN_STATES = ["yes", "no", "unknown", "none"] as const;
export type SignInState = (typeof SIGN_IN_STATES)[number];

/** One configured runtime, as `runtimeStatuses` in src/runtimes/status.ts judges it. */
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

export const SIGN_IN_WORDS: Readonly<Record<SignInState, string>> = { yes: "signed in", no: "not signed in", unknown: "could not tell", none: "none" };
