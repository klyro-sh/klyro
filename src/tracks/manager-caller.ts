import { isReallyInside } from "../paths-inside.js";
import type { SessionRecord } from "../sessions/registry.js";

/** The manager a command runs as, or which of the two checks failed. */
export type ManagerCaller =
  | { readonly kind: "manager"; readonly manager: SessionRecord }
  /** The name is no manager's in the session list. */
  | { readonly kind: "no-manager" }
  /** The command runs outside the folder of the manager it names. */
  | { readonly kind: "elsewhere"; readonly manager: SessionRecord };

/**
 * Whether a command that a session runs is a manager's. `session` is
 * `KLYRO_SESSION`, the caller's word: a session with no name passes "", which
 * is no record's name. So the folder it runs in must be that manager's too.
 * It throws nothing; each caller has its own text for a refusal.
 */
export async function managerCaller(sessions: readonly SessionRecord[], session: string, cwd: string): Promise<ManagerCaller> {
  const manager = sessions.find((s) => s.name === session && s.role === "manager");
  if (manager === undefined) return { kind: "no-manager" };
  return { kind: (await isReallyInside(manager.cwd, cwd)) ? "manager" : "elsewhere", manager };
}
