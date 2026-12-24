import type { BranchProtection } from "../codehost/codehost.js";
import type { GitHubClient } from "./client.js";

interface BypassActor {
  readonly actor_type?: string;
  readonly actor_id?: number | null;
}

/** GitHub's id for the built-in admin role in a ruleset's bypass list. */
const ADMIN_ROLE_ID = 5;

function actorName(actor: BypassActor): string {
  if (actor.actor_type === "RepositoryRole") return actor.actor_id === ADMIN_ROLE_ID ? "repository admins" : "a repository role";
  if (actor.actor_type === "OrganizationAdmin") return "organization admins";
  if (actor.actor_type === "Team") return "a team";
  if (actor.actor_type === "Integration") return "an app";
  if (actor.actor_type === "DeployKey") return "deploy keys";
  return actor.actor_type ?? "someone";
}

interface Rule {
  readonly type?: string;
  readonly ruleset_id?: number;
  readonly parameters?: { readonly required_approving_review_count?: number; readonly required_status_checks?: readonly unknown[] };
}

interface ClassicProtection {
  readonly required_signatures?: { readonly enabled?: unknown } | null;
  readonly required_pull_request_reviews?: { readonly required_approving_review_count?: number } | null;
  readonly required_status_checks?: { readonly contexts?: readonly string[]; readonly checks?: readonly unknown[] } | null;
  readonly enforce_admins?: { readonly enabled?: boolean } | null;
}

/** How many of a branch's rules one request reads, the most GitHub gives. */
const RULES_PAGE = 100;

/** GitHub's answer for a branch without classic protection. It also answers 404, with another message, to hide what a token may not see. */
const NOT_PROTECTED = "Branch not protected";

/** The message in the body of GitHub's answer; the error's own message has the documentation link added. */
function answeredMessage(error: unknown): unknown {
  return (error as { response?: { data?: { message?: unknown } } }).response?.data?.message;
}

/** `classicEnabled` is what classic protection says of signed commits, undefined when it did not say. */
function signaturesOf(rules: readonly Rule[], classicEnabled: boolean | undefined): BranchProtection["signatures"] {
  if (classicEnabled === true || rules.some((rule) => rule.type === "required_signatures")) return "required";
  // After a full page, a rule that was not read may require them.
  return classicEnabled === false && rules.length < RULES_PAGE ? "not-required" : "not-known";
}

/**
 * Reads how the default branch of `owner/repo` is protected. Rulesets are
 * readable with read access; classic protection needs admin, so a 403 there
 * is recorded and the rulesets alone decide.
 */
export async function readBranchProtection(client: GitHubClient, owner: string, repo: string): Promise<BranchProtection> {
  const { data: info } = await client.rest.repos.get({ owner, repo });
  const branch = info.default_branch;
  const { data: rules } = (await client.request("GET /repos/{owner}/{repo}/rules/branches/{branch}", { owner, repo, branch, per_page: RULES_PAGE })) as {
    data: Rule[];
  };
  let classic: ClassicProtection | undefined;
  let classicUnreadable: string | undefined;
  let classicSignatures: boolean | undefined;
  try {
    classic = (await client.request("GET /repos/{owner}/{repo}/branches/{branch}/protection", { owner, repo, branch })).data as ClassicProtection;
    const enabled = classic?.required_signatures?.enabled;
    if (typeof enabled === "boolean") classicSignatures = enabled;
  } catch (error) {
    const status = (error as { status?: number }).status;
    // 404: the branch has no classic protection.
    if (status !== 404) classicUnreadable = status === 403 ? "classic protection needs admin access to read" : (error as Error).message;
    if (status === 404 && answeredMessage(error) === NOT_PROTECTED) classicSignatures = false;
  }
  let requiresPullRequest = classic?.required_pull_request_reviews != null;
  let approvals = classic?.required_pull_request_reviews?.required_approving_review_count ?? 0;
  let statusChecks = (classic?.required_status_checks?.checks?.length ?? 0) || (classic?.required_status_checks?.contexts?.length ?? 0);
  const bypass: string[] = [];
  if (classic !== undefined && classic.enforce_admins?.enabled !== true) bypass.push("admins (classic protection does not include administrators)");
  // A ruleset's bypass list is readable only with admin access; an unreadable one is left out.
  for (const id of new Set(rules.map((r) => r.ruleset_id).filter((id): id is number => typeof id === "number"))) {
    const ruleset = await client
      .request("GET /repos/{owner}/{repo}/rulesets/{ruleset_id}", { owner, repo, ruleset_id: id })
      .then((r) => r.data as { name?: string; bypass_actors?: ReadonlyArray<BypassActor> })
      .catch(() => undefined);
    const actors = [...new Set((ruleset?.bypass_actors ?? []).map(actorName))];
    if (actors.length > 0) bypass.push(`${actors.join(" and ")} (ruleset "${ruleset?.name ?? id}")`);
  }
  for (const rule of rules) {
    if (rule.type === "pull_request") {
      requiresPullRequest = true;
      approvals = Math.max(approvals, rule.parameters?.required_approving_review_count ?? 0);
    }
    if (rule.type === "required_status_checks") statusChecks = Math.max(statusChecks, rule.parameters?.required_status_checks?.length ?? 0);
  }
  return {
    repo: `${owner}/${repo}`,
    branch,
    requiresPullRequest,
    signatures: signaturesOf(rules, classicSignatures),
    approvals,
    statusChecks,
    ...(classicUnreadable !== undefined ? { classicUnreadable } : {}),
    ...(bypass.length > 0 ? { bypass } : {}),
  };
}
