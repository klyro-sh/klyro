/**
 * The status of the configured AI runtimes as the server answers it, and the
 * words the page and `klyro runtime list` share. src/runtimes/status.ts judges;
 * the page only shows. This file imports nothing of Node, so the browser
 * bundle can use it.
 */
import type { RuntimeKind } from "../runtimes/choices.js";

export const RUNTIME_STATES = ["ok", "missing", "signed-out", "too-old", "not-ready", "unusable", "failed", "version-unknown", "cannot-say"] as const;
/** A probe's verdict; `failed` when the probe threw; `unusable` when the verdict is `ok` but something that uses the runtime cannot. */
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

/** What `GET /admin/runtimes` answers: `claude-code` first, then the config's order. */
export interface RuntimesView {
  readonly runtimes: readonly RuntimeStatus[];
}

export const SIGN_IN_WORDS: Readonly<Record<SignInState, string>> = { yes: "signed in", no: "not signed in", unknown: "could not tell", none: "none" };

interface StateBadge {
  readonly words: string;
  readonly tone: "good" | "warn" | "bad" | "neutral";
}

const CANNOT_TELL: StateBadge = { words: "Cannot tell", tone: "warn" };

const STATE_BADGES: Readonly<Record<RuntimeState, StateBadge>> = {
  ok: { words: "Ready", tone: "good" },
  missing: { words: "Not found", tone: "bad" },
  "signed-out": { words: "Signed out", tone: "bad" },
  "too-old": { words: "Too old", tone: "bad" },
  "not-ready": { words: "Not ready", tone: "bad" },
  unusable: { words: "Cannot be used", tone: "bad" },
  failed: CANNOT_TELL,
  "version-unknown": CANNOT_TELL,
  "cannot-say": CANNOT_TELL,
};

/** A row's badge. A runtime nothing uses has the same words with no alarm in the tone. */
export function runtimeBadge({ state, sessions, used }: Pick<RuntimeStatus, "state" | "sessions" | "used">): StateBadge {
  const badge = state === "ok" && sessions?.used === true && sessions.signIn === "unknown" ? CANNOT_TELL : STATE_BADGES[state];
  return used ? badge : { ...badge, tone: "neutral" };
}
