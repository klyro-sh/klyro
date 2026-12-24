import type { CheckResult } from "../doctor.js";
import type { CheckFix } from "../web/shared-admin.js";
import { RateLimitedError } from "../tracker/tracker.js";
import { LinearHttpError, linearQuery } from "./client.js";
import type { LinearSetup } from "./config.js";
import { operations } from "./operations.js";

/** Doctor's Linear check: the key signs in, and to the configured workspace and team. `toMapping` links to the mapping, for an answer that differs from it. Throws what to fix for a setting or key Klyro cannot use. */
export async function checkLinear(setup: LinearSetup, toMapping: CheckFix, request?: typeof fetch): Promise<Omit<CheckResult, "name">> {
  const { workspace, team: teamId, prefix } = setup.mapping();
  const key = setup.key();
  try {
    const answer = await linearQuery(key, operations.workspaceTeam, { id: teamId }, request);
    const urlKey = answer.viewer.organization.urlKey;
    if (urlKey === workspace && answer.team.id === teamId && answer.team.key === prefix) {
      return { status: "ok", detail: "Signed in to the configured Linear workspace and team with an owner-only key" };
    }
    return { status: "fail", detail: `The key's workspace is ${urlKey} and the team's prefix ${answer.team.key}. Check workspace, team and prefix in providers.linear`, fixes: [toMapping] };
  } catch (error) {
    if (error instanceof RateLimitedError) return { status: "warn", detail: `not checked: ${error.message}` };
    if (error instanceof LinearHttpError && (error.status === 401 || error.status === 403)) return { status: "fail", detail: error.message };
    return { status: "fail", detail: `Could not read the Linear team: ${(error as Error).message}. Check the connection and the team UUID in providers.linear` };
  }
}
