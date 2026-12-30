import type { Env } from "./paths.js";
import { Refusal } from "./refusal.js";
import type { StartedRole } from "./runtimes/choices.js";

/** Why each of the owner's commands is refused in a session. The guard (src/plugin/hooks.ts) refuses the calls with the same texts. */
export const TRACK_SET_OWNER_ONLY = "Only the owner changes a track switch, in a terminal or on the Settings page; a Klyro session never does.";
export const TRACK_REMOVE_OWNER_ONLY = "Only the owner removes a track, in a terminal or on the web page; a Klyro session never does.";
export const DECISION_ANSWER_OWNER_ONLY = "Only the owner answers decisions, in a terminal or on the inbox page; a Klyro session never does.";
export const GATE_OWNER_ONLY = "Only the owner changes a gate, in a terminal or on the Settings page; a Klyro session never does.";
export const PREVIEW_RUNTIME_OWNER_ONLY = "Only the owner lets workers run on a preview runtime, in a terminal or on the Settings page; a Klyro session never does.";
const PREVIEW_RUNTIME_PATH = ["sessions", "worker", "allowPreviewRuntime"];
/** The preview switch and each parent that holds it, as keys of `klyro config set`: setting a parent replaces the switch too. The command and the guard both refuse these. */
export const PREVIEW_RUNTIME_KEYS: readonly string[] = PREVIEW_RUNTIME_PATH.map((_, at) => PREVIEW_RUNTIME_PATH.slice(0, at + 1).join("."));
export const MERGE_RULE_OWNER_ONLY =
  "Only the owner changes whose pull requests Klyro merges by itself, on an answer without a signature or without its own scan and review, which files make it ask, whose checks count and whether this machine updates itself, in a terminal or on the Settings page; a Klyro session never does.";
/** Keys of `klyro config set` refused in a session as they stand: the triage's merges, the updates that make each of them ask, and each group that holds a key refused here. The other keys of these groups stay allowed. */
export const MERGE_RULE_KEYS: readonly string[] = ["selfImprovement", "selfImprovement.autoMerge", "selfImprovement.requireSignature", "selfImprovement.qualityGate", "selfImprovement.repo", "github", "updates", "updates.auto", "updates.channel"];
/** Keys refused with everything under them. */
export const MERGE_RULE_TREES: readonly string[] = ["sensitivePaths", "github.checksApp"];

/** Whether setting `key` changes what decides a merge that asks nobody, one on an unsigned answer, or one without a passed quality gate. The guard refuses the same keys. */
export function setsMergeRule(key: string): boolean {
  return MERGE_RULE_KEYS.includes(key) || MERGE_RULE_TREES.some((tree) => key === tree || key.startsWith(`${tree}.`));
}

export const APPROVE_MERGE_OWNER_ONLY = "Only the owner approves a merge, in a terminal or on the inbox page; a Klyro session never does.";
export const PRIORITY_OWNER_ONLY = "Only the owner prioritizes a ticket, in a terminal or on the web page; a Klyro session never does.";
export const SECRET_OWNER_ONLY = "Only the owner stores, lists and removes secrets, in a terminal; a Klyro session never does.";
export const DRAFT_OWNER_ONLY = "Only the owner edits, approves, sends back, publishes or abandons a draft, and lists or settles the edits of its approved sections, in a terminal or on the web page; a Klyro session never does.";
export const ENV_OWNER_ONLY = "Only the owner lists, makes, binds or removes environments, in a terminal; a Klyro session never does.";
export const LINEAR_KEY_OWNER_ONLY = "Only the owner checks, sets or removes the Linear API key, in a terminal; a Klyro session never does.";
export const LINEAR_CONNECT_OWNER_ONLY = "Only the owner lists the Linear teams, connects one or disconnects Linear, in a terminal; a Klyro session never does.";
export const PUSH_OWNER_ONLY = "Only the owner checks, sets or removes the Apple and Google push keys or sends a test push, in a terminal; a Klyro session never does.";
export const RUNTIME_SIGN_IN_OWNER_ONLY = "Only the owner signs an AI runtime in, in a terminal on Klyro's machine; a Klyro session or a script never does.";
export const TICKET_CLOSE_MANAGER_ONLY = "Only the owner or a track's manager closes a ticket; no other Klyro session does.";
export const TICKET_BLOCK_MANAGER_ONLY = "Only the owner or a track's manager makes one ticket block another; no other Klyro session does.";
export const TICKET_ISSUE_TRIAGE_ONLY =
  "Only the owner or the triage opens an issue on no track; no other Klyro session does. A manager opens a ticket with `klyro ticket add`, and a worker an issue with `klyro worker follow-up`.";
/** Follows a refusal of a session that says it manages the track, when its launch record does not bear that out: a manager an older Klyro started lacks the folders there. */
export const MANAGER_NOT_CONFIRMED =
  "This session says it is that manager, but Klyro's record of its start does not confirm it, as for a manager that an older Klyro started. Ask the owner to stop this session and start it again.";
export const TRIAGE_FOLLOW_TRIAGE_ONLY = "Only the owner or the triage records a pull request as the triage's; no other Klyro session does.";
export const CHECK_CHANGE_TRIAGE_ONLY =
  "Only the owner or the triage names a pull request with `klyro check --change`; no other Klyro session does. A worker runs `klyro check` in its ticket's worktree, without --change.";
export const ASK_AGAIN_MANAGER_ONLY = "Only the owner or the track's manager asks again about a held finding; no other Klyro session does.";
export const ASK_FINDING_MANAGER_ONLY = "Only the owner or the track's manager asks the owner about a held finding; no other Klyro session does. A worker tells its manager with `klyro worker ask`.";
export const BRIEF_CHECKOUT_MANAGER_ONLY = "Only the owner or a track's manager makes a checkout for a brief; no other Klyro session does.";

export const TICKET_TEXT_MANAGER_ONLY = "Only the owner, a track's manager or the triage runs `klyro ticket text`; no other Klyro session does. A worker reads an issue with `klyro worker issue`.";
export const REPO_CHANGES_MANAGER_ONLY =
  "Only the owner, a track's manager or the triage lists a repo's open changes; no other Klyro session does. `klyro change list <ticket>` prints the changes that close a ticket.";
export const EGRESS_KLYRO_ONLY = "Klyro runs the egress proxy itself; a session never starts it.";

/** Whether a command runs inside a Klyro session. An empty value counts as set: a session never unsets its way past this. */
export function inSession(env: Env): boolean {
  return env.KLYRO_ROLE !== undefined || env.KLYRO_SESSION !== undefined;
}

/**
 * Refuses a command inside any Klyro session. Called first in the command's
 * action, before an argument is parsed or a file is read. It belongs to the
 * command only: the web server calls the same services for the owner. A
 * session whose role is one of `allowed` may run it.
 */
export function refuseInSession(env: Env, reason: string, ...allowed: readonly StartedRole[]): void {
  if (inSession(env) && !allowed.some((role) => role === env.KLYRO_ROLE)) throw new Refusal(reason);
}

type TypedDeps = { readonly env: Env; readonly isTerminal?: (() => boolean) | undefined };

/** Whether standard input and output are both terminals. */
function atBothTerminals(deps: TypedDeps): boolean {
  return (deps.isTerminal ?? (() => process.stdin.isTTY === true && process.stdout.isTTY === true))();
}

/** Whether the owner types this command: outside every Klyro session, and in a terminal, never from a script. */
export function ownerTypes(deps: TypedDeps): boolean {
  return !inSession(deps.env) && atBothTerminals(deps);
}

/** Refuses a command unless the owner types it, as `ownerTypes` says. */
export function refuseUnlessOwnerTypes(deps: TypedDeps, reason: string): void {
  refuseInSession(deps.env, reason);
  if (!atBothTerminals(deps)) throw new Refusal(reason);
}
