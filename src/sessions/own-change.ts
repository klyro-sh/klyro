import { BranchNotFoundError, type ChangeEdit, ChangeWriteUnconfirmedError, type ChangeRead, type CodeHost, type OpenChange } from "../codehost/codehost.js";
import { closingReferences, hasClosingLine } from "../github/closing.js";
import { cutQualitySection } from "../quality/pr-body.js";
import { checkMarkers, qualityMarkerIn } from "../quality/report.js";
import { type ChangeRef, changeUrl, formatChangeRef, formatTicketRef, sameTicket, ticketClosingLine, type TicketRef, ticketShortId } from "../refs.js";
import { Refusal } from "../refusal.js";
import { SECRET_PATTERNS } from "../secrets.js";
import { hasUnsafeChar } from "../text.js";
import { trackerClosings } from "../tracker/closings.js";
import { readWorkerFile, type WorkerSelf, workerSelf, type WorkerSelfDeps } from "./worker-self.js";

/**
 * What a worker may do to its own ticket's change with the owner's sign-in.
 * The ticket and branch come from the session's record, never from the command
 * line, and every check that needs no network runs before the sign-in.
 */

/** The most characters (code points) a title may hold. */
const MAX_TITLE = 256;

/** The code host calls opening a change makes. */
export type OwnChangeHost = Pick<CodeHost, "owner" | "openChangesFrom" | "changesClosingEach" | "openDraftChange">;

/** The code host calls that find a worker's own open change. */
export type FindOwnHost = Pick<CodeHost, "owner" | "openChangesFrom">;
/** The code host calls editing a change makes. */
export type EditOwnHost = FindOwnHost & Pick<CodeHost, "readChange" | "editChange">;
/** The code host calls marking a change ready makes. */
export type ReadyOwnHost = FindOwnHost & Pick<CodeHost, "readChange" | "markChangeReady">;

export interface OwnChangeDeps<Host = OwnChangeHost> extends WorkerSelfDeps {
  /** Signs in and gives the ticket's code host; called only once the local checks passed. */
  readonly host: (ticket: TicketRef) => Promise<Host>;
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
  const closes = closing === undefined ? trackerClosings(title, ticket)?.[0] : formatTicketRef(closing);
  if (closes !== undefined) throw new Refusal(`the title closes ${closes}; reword it, and keep the closing line in the body file`);
  return title;
}

/** Why a body would not close the ticket alone, and what to do in the body's file; undefined when it would. */
function closingProblem(body: string, ticket: TicketRef): { readonly problem: string; readonly fix: string } | undefined {
  const ref = closingReferences(body, ticket).find((found) => !sameTicket(found, ticket));
  const closings = trackerClosings(body, ticket);
  const other = ref === undefined ? closings?.find((id) => id !== ticketShortId(ticket)) : formatTicketRef(ref);
  if (other !== undefined) return { problem: `also closes ${other}, and a PR closes only its own ticket`, fix: "reword that text" };
  // The clerk goes by the same reading, which may hide more than GitHub does, such as what follows an open fence in a quote.
  const unread = closings !== undefined && !closings.includes(ticketShortId(ticket));
  if (!unread && hasClosingLine(body, ticket)) return undefined;
  return {
    problem: `has no line that holds only "${ticketClosingLine(ticket)}" outside code and with no open <!-- before it (one in inline code counts too)`,
    fix: "put that line at the top of the file",
  };
}

/** Refuses a body GitHub would not link to the ticket alone, or that holds what only Klyro may write. Never quotes its text. */
export function checkBody(body: string, file: string, ticket: TicketRef): void {
  if (body.trim() === "") throw new Refusal(`${file} is empty; write the PR body in it`);
  if (holdsSecret(body)) throw new Refusal(`${file} looks like it holds a token or key; take it out`);
  const marker = qualityMarkerIn(body);
  if (marker !== undefined) throw new Refusal(`${file} holds ${marker}, which only klyro check report writes; take it out`);
  const closing = closingProblem(body, ticket);
  if (closing !== undefined) throw new Refusal(`${file} ${closing.problem}; ${closing.fix}`);
}

const isBy = (login: string) => (change: Pick<OpenChange, "author">) => change.author.toLowerCase() === login.toLowerCase();
/** A change and who opened it, for a refusal. */
const byAuthor = (change: OpenChange) => `${formatChangeRef(change.ref)} by ${change.author === "" ? "an unknown account" : change.author}`;
/** What a refusal tells a worker that cannot go on by itself. */
export const ASK = "ask your manager with klyro worker ask";

/** The worker session `command` runs in, with a branch on its record. */
export async function selfWithBranch(deps: WorkerSelfDeps, command: string): Promise<WorkerSelf> {
  const self = await workerSelf(deps, command);
  if (self.worktree.branch === "") throw new Refusal(`Klyro has no branch on record for ${self.session}; ${ASK}`);
  return self;
}

/** Refuses while a PR the clerk would take for this ticket's, or one from this worker's branch, is open. */
async function refuseExisting(host: OwnChangeHost, ticket: TicketRef, branch: string): Promise<void> {
  const [owner, fromBranch, [closing]] = await Promise.all([host.owner(), host.openChangesFrom(ticket, branch), host.changesClosingEach([ticket])]);
  const isOwners = isBy(owner);
  const name = formatTicketRef(ticket);
  // The read of the closing changes never rejects as a whole: one it could not read must not look like none.
  if (closing === undefined) throw new Error(`${name} was not read, so no PR was opened; run the same command again`);
  if (closing.status === "rejected") {
    const reason: unknown = closing.reason;
    throw new Error(`could not read which PRs close ${name}, so no PR was opened: ${reason instanceof Error ? reason.message : String(reason)}`, { cause: reason });
  }
  const mine = fromBranch.find(isOwners);
  if (mine !== undefined) {
    throw new Refusal(`${formatChangeRef(mine.ref)} is already open from ${branch} (${changeUrl(mine.ref)}); go on with that PR, and change it with klyro change edit`);
  }
  const [other] = fromBranch;
  if (other !== undefined) {
    throw new Refusal(`${byAuthor(other)} is already open from ${branch}; ${ASK}`);
  }
  const closer = closing.value.find((change) => change.state === "open" && isOwners(change));
  if (closer !== undefined) {
    throw new Refusal(`${formatChangeRef(closer.ref)} is already open and closes ${name}, and a ticket has one PR; ${ASK}`);
  }
}

/**
 * `klyro change open --title <text> --body-file <file>`: opens this worker's
 * draft PR from its branch into the repo's default branch. Returns the line to
 * print.
 */
export async function openOwnChange(deps: OwnChangeDeps, input: { readonly title: string; readonly bodyFile: string }): Promise<string> {
  const { ref, worktree } = await selfWithBranch(deps, "klyro change open");
  const { branch } = worktree;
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
    if (error instanceof ChangeWriteUnconfirmedError) {
      throw new Error(`${error.message}. The PR may have been made: run the same command again, and it names the PR if there is one`, { cause: error });
    }
    throw error;
  }
  return `Opened ${formatChangeRef(change)} as a draft from ${branch}: ${changeUrl(change)}. The clerk leaves it alone until it is marked ready.`;
}

/**
 * The one open change the owner's login opened from `branch`, the branch on
 * the session's record, read fresh. Another account's change from the branch
 * is never taken, and neither is one of several of the owner's.
 */
export async function findOwnChange(host: FindOwnHost, ticket: TicketRef, branch: string): Promise<OpenChange> {
  const [owner, open] = await Promise.all([host.owner(), host.openChangesFrom(ticket, branch)]);
  const [mine, ...more] = open.filter(isBy(owner));
  if (mine !== undefined && more.length === 0) return mine;
  if (mine !== undefined) {
    const names = [mine, ...more].map((change) => formatChangeRef(change.ref)).join(", ");
    throw new Refusal(`${owner} has more than one open PR from ${branch} (${names}), so nothing was changed; ${ASK}`);
  }
  if (open.length > 0) throw new Refusal(`the open PR from ${branch} is not ${owner}'s (${open.map(byAuthor).join(", ")}), so nothing was changed; ${ASK}`);
  throw new Refusal(`the repo has no open PR from ${branch}, the branch on this session's record, and a PR from another branch is not found; open one with klyro change open`);
}

/** Reads the change's body, state and base; refuses one that was closed or merged since it was found. */
export async function readOpen(host: Pick<CodeHost, "readChange">, ref: ChangeRef): Promise<ChangeRead> {
  const read = await host.readChange(ref);
  if (read.state !== "open") throw new Refusal(`${formatChangeRef(ref)} is ${read.state} now, so nothing was changed; ${ASK}`);
  return read;
}

/** Runs one write; when its answer was lost, says so with `notes`, which hold whether or not it worked. */
async function writeOnce(write: Promise<void>, notes: readonly string[] = []): Promise<void> {
  try {
    await write;
  } catch (error) {
    if (!(error instanceof ChangeWriteUnconfirmedError)) throw error;
    throw new Error([`${error.message}. It may have worked: run the same command again, which is safe either way.`, ...notes].join(" "), { cause: error });
  }
}

/** The text before and after a cut, joined by a blank line: only blank lines and trailing spaces at the join change. */
function joinAround(before: string, after: string): string {
  const head = before.trimEnd();
  const tail = after.trim() === "" ? "" : after.replace(/^(?:[ \t]*(?:\r\n|\r|\n))+/, "");
  return head === "" || tail === "" ? `${head}${tail}` : `${head}\n\n${tail}`;
}

function markersValid(text: string): boolean {
  try {
    checkMarkers(text);
    return true;
  } catch {
    return false;
  }
}

/** `text` without the whole, valid copies of the quality section it holds: only `klyro check report` writes that section. */
function dropQualityCopies(text: string): { readonly text: string; readonly dropped: boolean } {
  let left = text;
  // A copy with wrong markers inside stays, and checkBody then refuses its first marker.
  for (let cut = cutQualitySection(left); cut !== undefined && markersValid(cut.section); cut = cutQualitySection(left)) {
    left = joinAround(cut.before, cut.after);
  }
  return { text: left, dropped: left !== text };
}

/** The body to send: the file's text, then the quality section the change's body holds now, when its markers are valid. */
function withKeptSection(text: string, current: string): { readonly body: string; readonly kept: boolean; readonly refused: boolean } {
  const valid = markersValid(current);
  const section = valid ? cutQualitySection(current)?.section : undefined;
  const body = text.trimEnd();
  return { body: section === undefined ? body : `${body}\n\n${section}`, kept: section !== undefined, refused: !valid };
}

/**
 * `klyro change edit [--title <text>] [--body-file <file>]`: changes the title,
 * the body or both of this worker's own open PR, and keeps the quality section
 * `klyro check report` wrote. Returns the text to print.
 */
export async function editOwnChange(deps: OwnChangeDeps<EditOwnHost>, input: { readonly title?: string; readonly bodyFile?: string }): Promise<string> {
  const { ref: ticket, worktree } = await selfWithBranch(deps, "klyro change edit");
  const { title: titleText, bodyFile } = input;
  if (titleText === undefined && bodyFile === undefined) throw new Refusal("nothing to change; pass --title '<text>', --body-file <file> or both");
  const title = titleText === undefined ? undefined : checkTitle(titleText, ticket);
  let file: ReturnType<typeof dropQualityCopies> | undefined;
  if (bodyFile !== undefined) {
    file = dropQualityCopies(await readWorkerFile(worktree.path, bodyFile, "the PR body", deps.fs));
    checkBody(file.text, bodyFile, ticket);
  }

  const host = await deps.host(ticket);
  const { ref } = await findOwnChange(host, ticket, worktree.branch);
  let edit: ChangeEdit = title === undefined ? {} : { title };
  const notes: string[] = [];
  if (file !== undefined) {
    // The write is the next request after this read, so little can be written in between and lost.
    const { body, kept, refused } = withKeptSection(file.text, (await readOpen(host, ref)).body);
    edit = { ...edit, body };
    if (file.dropped) notes.push(`${bodyFile} held a copy of the quality section, which was left out: only klyro check report writes it.`);
    if (kept) notes.push("The PR's own quality section stays at the end of the body.");
    if (refused) notes.push("The PR's quality section had markers klyro check report refuses, so the new body does not hold it.");
    if (refused || (file.dropped && !kept)) notes.push("Run the quality reports again with klyro check report.");
  }
  await writeOnce(host.editChange(ref, edit), notes);
  const what = [...(title !== undefined ? ["title"] : []), ...(file !== undefined ? ["body"] : [])].join(" and ");
  return [`Changed the ${what} of ${formatChangeRef(ref)}: ${changeUrl(ref)}.`, ...notes].join(" ");
}

/**
 * `klyro change ready`: takes this worker's own open PR out of draft, once it
 * goes into the default branch and closes the ticket alone. It reads no
 * checks, reviews or quality gate: the clerk does, before it merges. Returns
 * the text to print.
 */
export async function readyOwnChange(deps: OwnChangeDeps<ReadyOwnHost>): Promise<string> {
  const { ref: ticket, worktree } = await selfWithBranch(deps, "klyro change ready");
  const host = await deps.host(ticket);
  const { ref, draft, defaultBranch } = await findOwnChange(host, ticket, worktree.branch);
  const name = formatChangeRef(ref);
  if (!draft) return `${name} is ready for review already: ${changeUrl(ref)}. Nothing was changed.`;

  const { baseRef, body } = await readOpen(host, ref);
  if (defaultBranch === "" || baseRef !== defaultBranch) {
    const named = defaultBranch === "" ? "the code host names no default branch" : `the default branch is ${defaultBranch}`;
    throw new Refusal(`${name} goes into ${baseRef} and ${named}, and the clerk merges only into the default branch, so it stays a draft; ${ASK}`);
  }
  const cut = cutQualitySection(body);
  const closing = closingProblem(cut === undefined ? body : joinAround(cut.before, cut.after), ticket);
  if (closing !== undefined) {
    throw new Refusal(`the body of ${name} ${closing.problem}, so it stays a draft; write the whole body to a file, ${closing.fix}, and send it with klyro change edit --body-file <file>`);
  }
  await writeOnce(host.markChangeReady(ref));
  return `Marked ${name} ready for review: ${changeUrl(ref)}. The clerk follows it from its next run.`;
}
