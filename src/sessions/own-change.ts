import { BranchNotFoundError, ChangeMaybeMadeError, type CodeHost, type OpenChange } from "../codehost/codehost.js";
import { closingReferences, hasClosingLine } from "../github/closing.js";
import { qualityMarkerIn } from "../quality/report.js";
import { type ChangeRef, changeUrl, formatChangeRef, formatTicketRef, sameTicket, type TicketRef } from "../refs.js";
import { Refusal } from "../refusal.js";
import { SECRET_PATTERNS } from "../secrets.js";
import { hasUnsafeChar } from "../text.js";
import { readWorkerFile, workerSelf, type WorkerSelfDeps } from "./worker-self.js";

/**
 * What a worker may do to its own ticket's change with the owner's sign-in.
 * The ticket and branch come from the session's record, never from the command
 * line, and every check that needs no network runs before the sign-in.
 */

/** The most characters (code points) a title may hold. */
const MAX_TITLE = 256;

/** The code host calls opening a change makes. */
export type OwnChangeHost = Pick<CodeHost, "owner" | "openChangesFrom" | "changesClosingEach" | "openDraftChange">;

export interface OwnChangeDeps extends WorkerSelfDeps {
  /** Signs in and gives the ticket's code host; called only once the local checks passed. */
  readonly host: (ticket: TicketRef) => Promise<OwnChangeHost>;
}

const holdsSecret = (text: string): boolean => SECRET_PATTERNS.some((pattern) => text.includes(pattern));

/** The title as it is sent. A title can become a commit message, where a closing reference counts too. */
export function checkTitle(text: string, ticket: TicketRef): string {
  const title = text.trim();
  if (title === "") throw new Refusal("the title is empty; pass --title '<text>'");
  const length = [...title].length;
  if (length > MAX_TITLE) throw new Refusal(`the title has ${length} characters; keep it to ${MAX_TITLE}`);
  if (hasUnsafeChar(title)) throw new Refusal("the title holds a line break or an invisible character; write it as one plain line");
  if (holdsSecret(title)) throw new Refusal("the title looks like it holds a token or key; take it out");
  const [closing] = closingReferences(title, ticket);
  if (closing !== undefined) throw new Refusal(`the title closes ${formatTicketRef(closing)}; reword it, and keep the closing line in the body file`);
  return title;
}

/** Refuses a body GitHub would not link to the ticket alone, or that holds what only Klyro may write. Never quotes its text. */
export function checkBody(body: string, file: string, ticket: TicketRef): void {
  const name = formatTicketRef(ticket);
  if (body.trim() === "") throw new Refusal(`${file} is empty; write the PR body in it`);
  if (holdsSecret(body)) throw new Refusal(`${file} looks like it holds a token or key; take it out`);
  const marker = qualityMarkerIn(body);
  if (marker !== undefined) throw new Refusal(`${file} holds ${marker}, which only klyro check report writes; take it out`);
  const other = closingReferences(body, ticket).find((ref) => !sameTicket(ref, ticket));
  if (other !== undefined) throw new Refusal(`${file} also closes ${formatTicketRef(other)}, and a PR closes only its own ticket; reword that text`);
  if (!hasClosingLine(body, ticket)) {
    throw new Refusal(
      `${file} has no line that holds only "Closes ${name}" outside code and with no open <!-- before it (one in inline code counts too); put that line at the top of the file`,
    );
  }
}

/** Refuses while a PR the clerk would take for this ticket's, or one from this worker's branch, is open. */
async function refuseExisting(host: OwnChangeHost, ticket: TicketRef, branch: string): Promise<void> {
  const [owner, fromBranch, [closing]] = await Promise.all([host.owner(), host.openChangesFrom(ticket, branch), host.changesClosingEach([ticket])]);
  const isOwners = (change: Pick<OpenChange, "author">) => change.author.toLowerCase() === owner.toLowerCase();
  const name = formatTicketRef(ticket);
  // The read of the closing changes never rejects as a whole: one it could not read must not look like none.
  if (closing === undefined) throw new Error(`${name} was not read, so no PR was opened; run the same command again`);
  if (closing.status === "rejected") {
    const reason: unknown = closing.reason;
    throw new Error(`could not read which PRs close ${name}, so no PR was opened: ${reason instanceof Error ? reason.message : String(reason)}`, { cause: reason });
  }
  const mine = fromBranch.find(isOwners);
  if (mine !== undefined) {
    throw new Refusal(`${formatChangeRef(mine.ref)} is already open from ${branch} (${changeUrl(mine.ref)}); go on with that PR`);
  }
  const [other] = fromBranch;
  if (other !== undefined) {
    const author = other.author === "" ? "an unknown account" : other.author;
    throw new Refusal(`${formatChangeRef(other.ref)} by ${author} is already open from ${branch}; ask your manager with klyro worker ask`);
  }
  const closer = closing.value.find((change) => change.state === "open" && isOwners(change));
  if (closer !== undefined) {
    throw new Refusal(`${formatChangeRef(closer.ref)} is already open and closes ${name}, and a ticket has one PR; ask your manager with klyro worker ask`);
  }
}

/**
 * `klyro change open --title <text> --body-file <file>`: opens this worker's
 * draft PR from its branch into the repo's default branch. Returns the line to
 * print.
 */
export async function openOwnChange(deps: OwnChangeDeps, input: { readonly title: string; readonly bodyFile: string }): Promise<string> {
  const { session, ref, worktree } = await workerSelf(deps, "klyro change open");
  const { branch } = worktree;
  if (branch === "") throw new Refusal(`Klyro has no branch on record for ${session}; ask your manager with klyro worker ask`);
  const title = checkTitle(input.title, ref);
  const body = await readWorkerFile(worktree.path, input.bodyFile, "the PR body", deps.fs);
  checkBody(body, input.bodyFile, ref);

  const host = await deps.host(ref);
  await refuseExisting(host, ref, branch);
  let change: ChangeRef;
  try {
    change = await host.openDraftChange(ref, { branch, title, body });
  } catch (error) {
    if (error instanceof BranchNotFoundError) {
      throw new Refusal(`the repo has no branch ${branch}, so no PR was opened; with the worktree on ${branch}, run klyro worker push, then run this command again`);
    }
    if (error instanceof ChangeMaybeMadeError) {
      throw new Error(`${error.message}. The PR may have been made: run the same command again, and it names the PR if there is one`, { cause: error });
    }
    throw error;
  }
  return `Opened ${formatChangeRef(change)} as a draft from ${branch}: ${changeUrl(change)}. The clerk leaves it alone until it is marked ready.`;
}
