import type { Command } from "commander";
import { systemClock } from "../clock.js";
import { type ContextDeps, createInbox, trackRegistry } from "../context.js";
import { isRepoTrustDecision } from "../decisions/model.js";
import { approvalOf, isRepoName, repoTrustBase, repoTrustDecisionId, repoTrustQuestion, type StandingApproval } from "../pipeline/repo-trust.js";
import { formatIssueRef, parseIssueRef, sameIssue } from "../tickets/ref.js";
import { formatTicketRef } from "../refs.js";
import { fromTicketRef } from "../tickets/ref.js";

export interface RepoTrustIo {
  readonly out: (text: string) => void;
}

/**
 * `klyro repo-trust …`: ask the owner for a standing folder-trust approval of
 * one repository, list them, and revoke one. The owner or a manager runs it;
 * a worker is denied it. Only the owner's passkey signature makes one count.
 */
export function registerRepoTrustCommands(program: Command, deps: ContextDeps, io: RepoTrustIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const now = () => (deps.clock ?? systemClock).now();

  const group = program.command("repo-trust").description("Standing approvals for the clerk to trust a repository's new worker folders");

  group
    .command("ask <repo>")
    .description("Ask the owner, in the inbox, to let the clerk trust <owner/repo>'s new worker folders for 30 days")
    .option("--track <track>", "the track whose manager hears the answer (owner/repo#n); default: the first registered track in the repo")
    .action(async (arg: string, options: { track?: string }) => {
      if (!isRepoName(arg)) throw new Error(`"${arg}" is not owner/repo`);
      const repo = arg.toLowerCase();
      const track = await trackFor(deps, repo, options.track);
      const { inbox } = await createInbox(deps);
      const at = now();
      const latest = await inbox.store.latest(repoTrustDecisionId(repo));
      const current = await approvalOf(inbox, latest, repo, at);
      switch (current.state) {
        case "open":
          throw new Error(`${current.id} already asks about ${repo}; answer it at ${inbox.url}`);
        case "active":
          throw new Error(`${current.id} already lets the clerk trust new worker folders of ${repo} until ${current.expiresAt}`);
        case "ask-each-time":
          // The owner declined: only they change that answer, so a manager cannot keep asking.
          throw new Error(`${current.id}: you chose to be asked for each folder; change that answer in the inbox`);
        case "not-signed":
        case "other-repo":
        case "expired":
          // Only the answer this state was read from: one given since, such as "ask-each-time", stays.
          await inbox.store.withdraw(current.id, "asked again", { answerAt: latest?.answer?.at });
          break;
        case "none":
        case "revoked":
          break;
      }
      const { decision } = await inbox.post(repoTrustQuestion(repo, track, at), { clerk: true, fresh: latest !== undefined });
      print(decision.posted.id);
      print(`Posted. Sign it in the inbox: ${inbox.url}`);
    });

  group
    .command("revoke <repo>")
    .description("End <owner/repo>'s standing approval; the clerk then asks for each new worker folder again")
    .action(async (arg: string) => {
      if (!isRepoName(arg)) throw new Error(`"${arg}" is not owner/repo`);
      const repo = arg.toLowerCase();
      const { inbox } = await createInbox(deps);
      const latest = await inbox.store.latest(repoTrustDecisionId(repo));
      // The owner's own "ask-each-time" answer stays: withdrawing it would let a manager ask again what they declined.
      const state = (await approvalOf(inbox, latest, repo, now())).state;
      if (latest === undefined || state === "none" || state === "revoked" || state === "ask-each-time") {
        return print(`No standing folder-trust approval for ${repo} to revoke.`);
      }
      await inbox.store.withdraw(latest.posted.id, "revoked by the owner (klyro repo-trust revoke)", { answerAt: latest.answer?.at });
      print(`Revoked ${latest.posted.id}. The clerk asks you for each new worker folder of ${repo} again.`);
    });

  group
    .command("list")
    .description("List each repository's standing approval, from its latest decision")
    .action(async () => {
      const { inbox } = await createInbox(deps);
      const at = now();
      // One entry per id base: the first decision under it names the repository the id was made for.
      const bases = new Map<string, string>();
      for (const d of await inbox.store.list()) {
        if (!isRepoTrustDecision(d) || d.posted.repoTrust === undefined) continue;
        const base = repoTrustBase(d.posted.id);
        if (base === undefined) continue;
        if (d.posted.id === base || !bases.has(base)) bases.set(base, d.posted.repoTrust.repo);
      }
      if (bases.size === 0) return print("No standing folder-trust approvals.");
      const rows: string[] = [];
      for (const [base, repo] of bases) {
        const state = await approvalOf(inbox, await inbox.store.latest(base), repo, at);
        rows.push(listLine(repo, state));
      }
      for (const row of rows.sort()) print(row);
    });
}

/** The track `ask` posts on: the one named, which must be registered and in `repo`, or the first registered one in `repo`. */
async function trackFor(deps: ContextDeps, repo: string, named: string | undefined): Promise<string> {
  const tracks = await trackRegistry(deps.paths).list();
  const inRepo = (ref: { owner: string; repo: string }) => `${ref.owner}/${ref.repo}`.toLowerCase() === repo;
  if (named !== undefined) {
    let ref;
    try {
      ref = parseIssueRef(named);
    } catch {
      throw new Error(`${named} is not a registered track`);
    }
    const entry = tracks.find((t) => sameIssue(fromTicketRef(t.ref), ref));
    if (entry === undefined) throw new Error(`${named} is not a registered track`);
    if (!inRepo(fromTicketRef(entry.ref))) throw new Error(`${named} is not in ${repo}`);
    return formatTicketRef(entry.ref);
  }
  const entry = tracks.find((t) => inRepo(fromTicketRef(t.ref)));
  if (entry === undefined) throw new Error(`no registered track is in ${repo}; name one with --track <owner/repo#n>`);
  return formatTicketRef(entry.ref);
}

function listLine(repo: string, approval: StandingApproval): string {
  switch (approval.state) {
    case "none":
      return `${repo}  NONE`;
    case "active":
      return `${repo}  ACTIVE  ${approval.id}  signed ${approval.signedAt}, expires ${approval.expiresAt}`;
    case "open":
      return `${repo}  OPEN  ${approval.id}`;
    case "not-signed":
      return `${repo}  NOT SIGNED  ${approval.id}  ${approval.why}`;
    case "ask-each-time":
      return `${repo}  ASK EACH TIME  ${approval.id}  since ${approval.at}`;
    case "expired":
      return `${repo}  EXPIRED  ${approval.id}  ${approval.expiresAt}`;
    case "other-repo":
      return `${repo}  OTHER REPO  ${approval.id}  names ${approval.names}`;
    case "revoked":
      return `${repo}  REVOKED  ${approval.id}  ${approval.at}: ${approval.reason}`;
  }
}
