import type { CheckResult } from "../doctor.js";
import type { CheckFix } from "../web/shared-admin.js";
import { RateLimitedError } from "../tracker/tracker.js";
import { LinearHttpError, linearQuery } from "./client.js";
import type { LinearSetup, Mapping } from "./config.js";
import { operations } from "./operations.js";

/** What Linear says of a mapping's team: whether it is the one mapped, with the workspace and prefix it has. Throws what `linearQuery` does. */
export async function readWorkspaceTeam(
  key: string,
  { workspace, team, prefix }: Pick<Mapping, "workspace" | "team" | "prefix">,
  request?: typeof fetch,
): Promise<{ readonly matches: boolean; readonly workspace: string; readonly prefix: string }> {
  const { viewer, team: found } = await linearQuery(key, operations.workspaceTeam, { id: team }, request);
  const { urlKey } = viewer.organization;
  return { matches: urlKey === workspace && found.id === team && found.key === prefix, workspace: urlKey, prefix: found.key };
}

/** Doctor's Linear check: the key signs in, and to the configured workspace and team. `toMapping` links to the mapping, for an answer that differs from it. Throws what to fix for a setting or key Klyro cannot use. */
export async function checkLinear(setup: LinearSetup, toMapping: CheckFix, request?: typeof fetch): Promise<Omit<CheckResult, "name">> {
  const mapping = setup.mapping();
  const key = setup.key();
  try {
    const { matches, workspace, prefix } = await readWorkspaceTeam(key, mapping, request);
    if (matches) {
      return { status: "ok", detail: "Signed in to the configured Linear workspace and team with an owner-only key" };
    }
    return { status: "fail", detail: `The key's workspace is ${workspace} and the team's prefix ${prefix}. Check workspace, team and prefix in providers.linear`, fixes: [toMapping] };
  } catch (error) {
    if (error instanceof RateLimitedError) return { status: "warn", detail: `not checked: ${error.message}` };
    if (error instanceof LinearHttpError && (error.status === 401 || error.status === 403)) return { status: "fail", detail: error.message };
    return { status: "fail", detail: `Could not read the Linear team: ${(error as Error).message}. Check the connection and the team UUID in providers.linear` };
  }
}
