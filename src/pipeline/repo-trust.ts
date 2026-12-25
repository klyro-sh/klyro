import { createHash } from "node:crypto";
import type { Inbox } from "../decisions/inbox.js";
import { type Decision, REPO_TRUST_ASK_EACH_TIME } from "../decisions/model.js";
import { type RuntimeKind, type RuntimeScreen, SESSION_SCREENS } from "../runtimes/index.js";
import { anyOf } from "../text.js";

export { isRepoName } from "../patterns.js";

/**
 * A standing folder-trust approval: the owner's signed permission for the
 * clerk to answer the folder-trust prompt in a repository's new worker
 * folders for 30 days (SPEC "Decision inbox"), for workers on the runtimes
 * its `repoTrust.runtimes` names. It is a decision under
 * `repoTrustDecisionId(repo)`; the latest one under that id is the record.
 * Nothing here writes a file: the decision store does, and Klyro never writes
 * Claude Code's own files, nor the owner's own Codex files. The clerk uses it in `TrustWatch.standing` (src/pipeline/trust.ts).
 */

export const REPO_TRUST_DAYS = 30;
export const REPO_TRUST_MS = REPO_TRUST_DAYS * 24 * 60 * 60_000;

/** The runtime kinds a standing approval and `gates.folderTrust` may cover, by the owner's decision codex-folder-trust-approvals. A new kind needs a decision of its own. */
export const FOLDER_TRUST_KINDS = ["claude-code", "codex"] as const satisfies readonly RuntimeKind[];

/** Whether an approval or the list may cover workers on a runtime of `kind` at all. */
export function isFolderTrustKind(kind: RuntimeKind): boolean {
  return FOLDER_TRUST_KINDS.some((covered) => covered === kind);
}

/** What an approval without `repoTrust.runtimes` covers: the text its owner signed names Claude Code only. */
const KINDS_WITHOUT_FIELD: readonly RuntimeKind[] = ["claude-code"];

/** The display names of those of `kinds` that Klyro uses an approval or the list for, such as "Claude Code and Codex CLI". */
export function folderTrustNames(kinds: readonly RuntimeKind[]): string {
  return FOLDER_TRUST_KINDS.filter((kind) => kinds.includes(kind))
    .map((kind) => SESSION_SCREENS[kind].runtimeName)
    .join(" and ");
}

/** The runtime's project settings files as a question lists them, such as "a, b or c". */
export function projectConfigNames(runtime: RuntimeScreen): string {
  return anyOf(runtime.reader.trust.projectConfig, "project settings");
}

/** The option the owner signs to grant the approval, and the one that ends it. */
export const STANDING = "standing";
export const ASK_EACH_TIME = REPO_TRUST_ASK_EACH_TIME;

/** The effect text of the option that grants the approval: what the owner signed in decision repo-level-folder-trust, widened to Codex CLI by codex-folder-trust-approvals. */
export const STANDING_EFFECT =
  "One signed answer lets the clerk answer the prompt for this repo's new worker folders for 30 days, with no new question each time. It holds for workers on Claude Code and on Codex CLI. Every folder still passes all of today's checks: Klyro's own worktree, a live worker record, the real prompt. The clerk does not trust a folder that holds project settings files of the worker's own runtime: on Claude Code it asks you, on Codex CLI you answer in the session's window. You can revoke it from the inbox or the CLI. Klyro writes neither Claude Code's nor your own Codex files for it.";

/** The decision id of a repository's standing approval: `repo-trust-` and 16 hex characters. */
export function repoTrustDecisionId(repo: string): string {
  return `repo-trust-${createHash("sha256").update(repo.toLowerCase()).digest("hex").slice(0, 16)}`;
}

/** The id `repoTrustDecisionId` made that `id` continues (`<base>`, `<base>-2`, …), if it is one. */
export function repoTrustBase(id: string): string | undefined {
  return /^(repo-trust-[0-9a-f]{16})(?:-\d+)?$/.exec(id)?.[1];
}

/** The decision `klyro repo-trust ask` posts for `repo` on `track`, at `now`. */
export function repoTrustQuestion(repo: string, track: string, now: number) {
  const name = repo.toLowerCase();
  const [owner = "", short = ""] = name.split("/");
  const expiresAt = new Date(now + REPO_TRUST_MS).toISOString();
  const claude = SESSION_SCREENS["claude-code"];
  const codex = SESSION_SCREENS.codex;
  return {
    id: repoTrustDecisionId(name),
    track,
    session: "clerk",
    kind: "approval" as const,
    askFirst: "loosen-access" as const,
    repoTrust: { repo: name, expiresAt, runtimes: [...FOLDER_TRUST_KINDS] },
    question: `Let the clerk trust new worker folders of \`${name}\` until ${expiresAt.slice(0, 10)}?`,
    why: `Trusting a folder lets ${claude.runtimeName} or ${codex.runtimeName} load its project settings and hooks. A standing approval lets the clerk answer the folder-trust prompt of both for this repo's new worker folders without asking you each time.`,
    evidence: [
      { fact: `Worker folders of \`${name}\` are \`<state>/worktrees/${owner}/${short}/<n>\`, one per ticket.`, source: "Workspaces.worktreePath (src/sessions/git.ts)" },
      {
        fact: `On ${claude.runtimeName}, a folder holding ${projectConfigNames(claude)} still asks you.`,
        source: "the clerk's checks (src/pipeline/trust.ts, klyro-sh/klyro#110)",
      },
      {
        fact: `On ${codex.runtimeName}, which trusts the whole clone, the clerk looks in the folder and in Klyro's clone of the repo. While either holds ${projectConfigNames(codex)}, it presses nothing and you answer in the session's window.`,
        source: "the clerk's checks (src/pipeline/trust.ts, klyro-sh/klyro#782)",
      },
      { fact: `The approval ends at ${expiresAt}, or when you revoke it.`, source: "the decision's repoTrust.expiresAt" },
    ],
    options: [
      {
        id: STANDING,
        label: "Trust new worker folders for 30 days",
        effect: STANDING_EFFECT,
        example: `You sign once for ${name}. Workers on its next tickets start without stopping, but the worktree of a worker on ${claude.runtimeName} whose branch adds ${claude.reader.trust.projectConfig.at(-1)} asks you.`,
      },
      {
        id: ASK_EACH_TIME,
        label: "Ask for each folder",
        effect: "The clerk asks you once per worker folder, as before. Choosing this after the other option ends the standing approval.",
        example: `Each new worker of ${name} waits at the folder-trust prompt until you answer its own question.`,
      },
    ],
    recommended: STANDING,
    recommendedBecause: "You chose standing approvals per repository (decision repo-level-folder-trust), for workers on both runtimes (decision codex-folder-trust-approvals); every folder still passes the per-folder checks.",
    meanwhile:
      "The clerk asks you for each worker folder until you sign; from then on it uses this approval, and the 30 days run from when this was asked.",
  };
}

/**
 * The reason the clerk withdraws an approval with once it is past its
 * `expiresAt`. It is stored in the decision and `onlyRanOut` compares it, so
 * with another wording an approval withdrawn before counts as revoked.
 */
export function expiryReason(expiresAt: string): string {
  return `expired at ${expiresAt}`;
}

/** Where a repository's standing approval stands. Only `active` lets the clerk trust a folder under it, for workers on its `runtimes`; `folderTrustSource` says when `gates.folderTrust` does. */
export type StandingApproval =
  | { readonly state: "none" }
  /** `expired`: an approval the owner signed that only ran out, and the clerk withdrew for that. */
  | { readonly state: "revoked"; readonly id: string; readonly at: string; readonly reason: string; readonly expired: boolean }
  | { readonly state: "open"; readonly id: string }
  | { readonly state: "not-signed"; readonly id: string; readonly why: string }
  | { readonly state: "ask-each-time"; readonly id: string; readonly at: string }
  | { readonly state: "other-repo"; readonly id: string; readonly names: string }
  | { readonly state: "expired"; readonly id: string; readonly expiresAt: string }
  | { readonly state: "active"; readonly id: string; readonly repo: string; readonly signedAt: string; readonly expiresAt: string; readonly runtimes: readonly RuntimeKind[] };

export type ActiveApproval = Extract<StandingApproval, { state: "active" }>;

type InboxReader = Pick<Inbox, "store" | "viewOf">;

/**
 * The standing approval of `repo` at `now`, read fresh from the decision
 * files every call: only the latest decision under its id counts, and its
 * signature is checked again from the files.
 */
export async function standingApproval(inbox: InboxReader, repo: string, now: number): Promise<StandingApproval> {
  const latest = await inbox.store.latest(repoTrustDecisionId(repo));
  return approvalOf(inbox, latest, repo.toLowerCase(), now);
}

/** The state `latest` gives the approval of `repo`, the first that applies. */
export async function approvalOf(inbox: Pick<Inbox, "viewOf">, latest: Decision | undefined, repo: string, now: number): Promise<StandingApproval> {
  if (latest === undefined) return { state: "none" };
  const id = latest.posted.id;
  if (latest.status === "withdrawn") {
    const reason = latest.withdrawn?.reason ?? "";
    return { state: "revoked", id, at: latest.withdrawn?.at ?? latest.postedAt, reason, expired: await onlyRanOut(inbox, latest, reason, repo, now) };
  }
  const answer = latest.answer;
  if (latest.status !== "answered" || answer === undefined) return { state: "open", id };
  const signature = (await inbox.viewOf(latest)).signature;
  if (signature.state !== "signed") return { state: "not-signed", id, why: signature.state === "invalid" ? signature.why : "the answer is not signed" };
  if (answer.chosen !== STANDING) return { state: "ask-each-time", id, at: answer.at };
  const trust = latest.posted.repoTrust;
  if (trust === undefined || trust.repo !== repo) return { state: "other-repo", id, names: trust?.repo ?? "" };
  const ends = Date.parse(trust.expiresAt);
  // The signature covers expiresAt, but a term longer than the owner's 30 days is never honoured.
  if (!(now < ends) || ends - Date.parse(latest.postedAt) > REPO_TRUST_MS) return { state: "expired", id, expiresAt: trust.expiresAt };
  return { state: "active", id, repo, signedAt: answer.at, expiresAt: trust.expiresAt, runtimes: trust.runtimes ?? KINDS_WITHOUT_FIELD };
}

/** Whether a withdrawn decision is an approval of `repo` the owner signed, withdrawn only because its time was up. */
async function onlyRanOut(inbox: Pick<Inbox, "viewOf">, decision: Decision, reason: string, repo: string, now: number): Promise<boolean> {
  const trust = decision.posted.repoTrust;
  if (trust === undefined || trust.repo !== repo || decision.answer?.chosen !== STANDING) return false;
  if (reason !== expiryReason(trust.expiresAt) || !(now >= Date.parse(trust.expiresAt))) return false;
  return (await inbox.viewOf(decision)).signature.state === "signed";
}

/**
 * Whether `gates.folderTrust` (`listed`) lets the clerk trust new worker
 * folders of `repo`, given where its standing approval stands: only with no
 * such decision, or a signed approval that ran out. The owner's own answer
 * about the repository, and a question still open, win over the list.
 */
export function folderTrustApplies(listed: readonly string[], repo: string, approval: StandingApproval): boolean {
  if (!listed.includes(repo)) return false;
  return approval.state === "none" || approval.state === "expired" || (approval.state === "revoked" && approval.expired);
}

/** What lets the clerk trust a new worker folder without a question. */
export type FolderTrustSource = { readonly kind: "approval"; readonly approval: ActiveApproval } | { readonly kind: "gate" };

/**
 * What lets the clerk trust new worker folders of `repo` for a worker on a
 * runtime of `kind`: its active approval when that covers the kind, else
 * `gates.folderTrust` (`listed`). An active approval that does not cover the
 * kind says nothing about it, so it does not stand in the way of the list.
 * Undefined when neither does, and for every kind outside `FOLDER_TRUST_KINDS`.
 */
export function folderTrustSource(listed: readonly string[], repo: string, approval: StandingApproval, kind: RuntimeKind): FolderTrustSource | undefined {
  if (!isFolderTrustKind(kind)) return undefined;
  if (approval.state !== "active") return folderTrustApplies(listed, repo, approval) ? { kind: "gate" } : undefined;
  if (approval.runtimes.includes(kind)) return { kind: "approval", approval };
  return listed.includes(repo) ? { kind: "gate" } : undefined;
}
