import { isAbsolute, join, relative } from "node:path";
import type { Env } from "../paths.js";
import { Refusal } from "../refusal.js";
import { SECRET_PATTERNS } from "../secrets.js";
import { checklistProblem } from "../tickets/result-checklist.js";
import type { TrackService } from "../tracks/service.js";
import { formatTicketRef, parseTicketRef, sameTicket } from "../refs.js";
import { SessionRegistry } from "./registry.js";
import { nodeSafeFileSystem, readVerified, type SafeFileHandle, type SafeFileSystem } from "./safe-read.js";

/** The most bytes a result may hold. */
export const MAX_RESULT_BYTES = 60_000;

/** The file calls `klyro worker report` makes; the shared safe read's. */
export type ResultFileHandle = SafeFileHandle;
export type ResultFileSystem = SafeFileSystem;
export const nodeResultFileSystem: ResultFileSystem = nodeSafeFileSystem;

/** The services `reportResult` uses. */
export interface ReportDeps {
  readonly env: Env;
  readonly stateDir: string;
  /** The folder the command runs in; the process's when unset. */
  readonly cwd?: string;
  readonly tracks: () => Promise<Pick<TrackService, "readBrief" | "postResult" | "setStatus">>;
  readonly fs?: ResultFileSystem;
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Reads a result file the worker wrote in its worktree, from outside the
 * sandbox. `file` is a plain name in the worktree's top folder: a folder in
 * the path could be swapped for a symlink between the checks and the open,
 * and O_NOFOLLOW guards only the last part. The worker cannot replace the
 * worktree itself, as it cannot write its parent. The file's real path must
 * be inside the worktree's real path; it is opened without following a
 * symlink, must be a regular file with one link and at most
 * MAX_RESULT_BYTES, and must still be the same file, inside the worktree,
 * after the open. No refusal quotes the file's text.
 */
export async function readResultFile(worktree: string, file: string, fs: ResultFileSystem = nodeResultFileSystem): Promise<string> {
  const outside = () => new Refusal(`${file} is not a file in this worker's worktree; pass the name of a file in its top folder`);
  const changed = () => new Refusal(`${file} changed while Klyro read it`);
  if (file === "" || file.includes("/") || file.includes("\\")) throw outside();
  const root = await fs.realpath(worktree);
  const requested = join(root, file);
  let real: string;
  try {
    real = await fs.realpath(requested);
  } catch {
    throw new Refusal(`${file} does not exist; write the result to a file in this worker's worktree`);
  }
  if (!inside(root, real)) throw outside();
  const tooBig = () => new Refusal(`${file} is over 60,000 bytes; shorten the result`);
  return readVerified(
    {
      path: requested,
      real,
      maxBytes: MAX_RESULT_BYTES,
      stillAllowed: (again) => inside(root, again),
      refuse: {
        changed,
        notRegular: () => new Refusal(`${file} is not a regular file`),
        hardLinks: () => new Refusal(`${file} has other hard links; write the result to a new file`),
        tooBig,
        openFailed: (code) => new Refusal(`${file} could not be opened (${code})`),
      },
    },
    fs,
  );
}

/**
 * `klyro worker report --file <file>`: posts a `ships: none` ticket's result
 * as a result comment and moves the ticket from working to review. Every
 * session, folder, file and text check runs before any GitHub call. Returns
 * the line to print, which says whether the result's acceptance list passes;
 * a list that does not pass never stops the report.
 */
export async function reportResult(deps: ReportDeps, file: string): Promise<string> {
  const fs = deps.fs ?? nodeResultFileSystem;
  const session = deps.env.KLYRO_SESSION;
  if (deps.env.KLYRO_ROLE !== "worker" || session === undefined || session === "") {
    throw new Refusal("`klyro worker report` runs only inside a Klyro worker session");
  }
  const record = await new SessionRegistry(join(deps.stateDir, "sessions.json")).get(session);
  const worktree = record?.role === "worker" ? record.worktree : undefined;
  if (record === undefined || worktree === undefined) throw new Refusal(`Klyro has no worktree on record for ${session}`);
  const ref = parseTicketRef(record.ref);
  const name = formatTicketRef(ref);
  const claimed = deps.env.KLYRO_REF;
  if (claimed !== undefined && claimed !== "") {
    let same = false;
    try {
      same = sameTicket(parseTicketRef(claimed), ref);
    } catch {
      same = false;
    }
    if (!same) throw new Refusal(`KLYRO_REF (${claimed}) is not this session's ticket (${name})`);
  }
  const cwd = deps.cwd ?? process.cwd();
  const [root, here] = await Promise.all([fs.realpath(worktree.path), fs.realpath(cwd)]);
  // The file is read from the worktree's top folder, so the command must run there too:
  // from a subfolder a plain name would name another file than the worker meant.
  if (root !== here) throw new Refusal("klyro worker report runs from this worker's worktree, in its top folder");

  const text = await readResultFile(worktree.path, file, fs);
  if (text.trim() === "") throw new Refusal(`${file} is empty`);
  if (SECRET_PATTERNS.some((pattern) => text.includes(pattern))) throw new Refusal("the result looks like it holds a token or key; take it out");

  const tracks = await deps.tracks();
  const brief = await tracks.readBrief(ref);
  if (brief.brief === undefined) throw new Refusal(`${name} has no brief Klyro can read; ask your manager with klyro worker ask`);
  if (brief.review === "untrusted") throw new Refusal(`someone other than the owner last edited ${name}'s issue; ask your manager with klyro worker ask`);
  if (brief.brief.ships !== "none") throw new Refusal(`${name}'s brief does not say ships: none; open a PR instead`);
  if (brief.status !== "working") throw new Refusal(`${name} is ${brief.status}, not working`);

  const posted = await tracks.postResult(ref, text);
  try {
    await tracks.setStatus(ref, "review", { from: ["working"] });
  } catch (error) {
    throw new Error(`posted the result (${posted.url}) but could not move ${name} to review (${(error as Error).message}); run klyro worker report again, or ask your manager`);
  }
  const items = brief.brief.acceptance;
  const problem = checklistProblem(text, items);
  const list = problem === undefined ? `Its acceptance list marks all ${items.length} items PASS.` : `Its acceptance list does not pass: ${problem}.`;
  return `Posted the result on ${name}: ${posted.url}. ${name} is now in review; the owner accepts it in the inbox, or Klyro accepts it under gates.acceptResults. ${list}`;
}
