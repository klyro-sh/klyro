import type { GitHubClient } from "./client.js";

/** What guards a repo's default branch: classic branch protection and rulesets together. */
export interface BranchProtection {
  readonly repo: string;
  readonly branch: string;
  /** A pull request is required before anything reaches the branch. */
  readonly requiresPullRequest: boolean;
  /** The most approvals any rule requires. */
  readonly approvals: number;
  /** How many status checks must pass. */
  readonly statusChecks: number;
  /** Set when classic protection could not be read (it needs admin access); rulesets were still read. */
  readonly classicUnreadable?: string;
  /** Who can skip the rules: classic protection that does not bind admins, or a ruleset's bypass list. */
  readonly bypass?: readonly string[];
}

/** The rules missing from Klyro's bar: a PR, at least one approval, and at least one required check. */
export function ruleGaps(p: BranchProtection): string[] {
  const gaps: string[] = [];
  if (!p.requiresPullRequest) gaps.push("no rule requires a pull request");
  else if (p.approvals < 1) gaps.push("pull requests need no approval");
  if (p.statusChecks < 1) gaps.push("no status check is required");
  return gaps;
}

/** Who can skip the rules, each as a gap. */
export function bypassGaps(p: BranchProtection): string[] {
  return (p.bypass ?? []).map((who) => `${who} can bypass it`);
}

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
  readonly required_pull_request_reviews?: { readonly required_approving_review_count?: number } | null;
  readonly required_status_checks?: { readonly contexts?: readonly string[]; readonly checks?: readonly unknown[] } | null;
  readonly enforce_admins?: { readonly enabled?: boolean } | null;
}

/**
 * Reads how the default branch of `owner/repo` is protected. Rulesets are
 * readable with read access; classic protection needs admin, so a 403 there
 * is recorded and the rulesets alone decide.
 */
export async function readBranchProtection(client: GitHubClient, owner: string, repo: string): Promise<BranchProtection> {
  const { data: info } = await client.rest.repos.get({ owner, repo });
  const branch = info.default_branch;
  const { data: rules } = (await client.request("GET /repos/{owner}/{repo}/rules/branches/{branch}", { owner, repo, branch, per_page: 100 })) as {
    data: Rule[];
  };
  let classic: ClassicProtection | undefined;
  let classicUnreadable: string | undefined;
  try {
    classic = (await client.request("GET /repos/{owner}/{repo}/branches/{branch}/protection", { owner, repo, branch })).data as ClassicProtection;
  } catch (error) {
    const status = (error as { status?: number }).status;
    // 404: the branch has no classic protection.
    if (status !== 404) classicUnreadable = status === 403 ? "classic protection needs admin access to read" : (error as Error).message;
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
    approvals,
    statusChecks,
    ...(classicUnreadable !== undefined ? { classicUnreadable } : {}),
    ...(bypass.length > 0 ? { bypass } : {}),
  };
}
