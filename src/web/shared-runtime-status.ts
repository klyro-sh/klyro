/**
 * What `GET /admin/runtimes` answers and the badge the page shows for each row.
 * src/runtimes/status.ts judges; the page only shows. This file imports nothing
 * of Node, so the browser bundle can use it.
 */
import type { RuntimeState, RuntimeStatus } from "../runtimes/status-row.js";

export { RUNTIME_STATES, type RuntimeState, type RuntimeStatus, SIGN_IN_STATES, SIGN_IN_WORDS, type SignInState } from "../runtimes/status-row.js";

/** What `GET /admin/runtimes` answers: `claude-code` first, then the config's order. */
export interface RuntimesView {
  readonly runtimes: readonly RuntimeStatus[];
}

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
