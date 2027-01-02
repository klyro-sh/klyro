import { isAbsolute, join, relative } from "node:path";
import type { Env } from "../paths.js";
import { formatTicketRef, parseTicketRef, sameTicket, type TicketRef } from "../refs.js";
import { Refusal } from "../refusal.js";
import { type SessionRecord, SessionRegistry } from "./registry.js";
import { nodeSafeFileSystem, readVerified, type SafeFileSystem } from "./safe-read.js";

/**
 * What a worker's command knows about its own session, for the commands that
 * run outside its sandbox and act for its ticket (`klyro worker report`,
 * `klyro change open`, `klyro change edit`, `klyro change ready`,
 * `klyro change rerun`, `klyro change comment`, `klyro change reply`,
 * `klyro change resolve`, `klyro worker follow-up`, `klyro worker run`): the session's record,
 * never the command line, says which ticket, worktree and branch are the
 * worker's.
 * Nothing here calls the network.
 */

/** The most bytes a file such a command reads may hold. */
export const MAX_WORKER_FILE_BYTES = 60_000;

export interface WorkerSelfDeps {
  readonly env: Env;
  readonly stateDir: string;
  /** The folder the command runs in; the process's when unset. */
  readonly cwd?: string;
  readonly fs?: SafeFileSystem;
}

/** The worker session a command runs in, as `sessions.json` records it. */
export interface WorkerSelf {
  readonly session: string;
  readonly ref: TicketRef;
  /** The track it was started on, as the record has it and not parsed, so a bad one fails only the command that needs it; missing when it has none. */
  readonly track?: string;
  readonly worktree: NonNullable<SessionRecord["worktree"]>;
}

/**
 * The worker session that `env` names, as its record has it. Refuses, in this
 * order: a session that is not a worker's, one with no worktree on record, and
 * a `KLYRO_REF` that names another ticket.
 */
export async function workerOnRecord(deps: Pick<WorkerSelfDeps, "env" | "stateDir">, command: string): Promise<WorkerSelf> {
  const session = deps.env.KLYRO_SESSION;
  if (deps.env.KLYRO_ROLE !== "worker" || session === undefined || session === "") {
    throw new Refusal(`\`${command}\` runs only inside a Klyro worker session`);
  }
  const record = await new SessionRegistry(join(deps.stateDir, "sessions.json")).get(session);
  const worktree = record?.role === "worker" ? record.worktree : undefined;
  if (record === undefined || worktree === undefined) throw new Refusal(`Klyro has no worktree on record for ${session}`);
  const ref = parseTicketRef(record.ref);
  const claimed = deps.env.KLYRO_REF;
  if (claimed !== undefined && claimed !== "") {
    let same = false;
    try {
      same = sameTicket(parseTicketRef(claimed), ref);
    } catch {
      same = false;
    }
    if (!same) throw new Refusal(`KLYRO_REF (${claimed}) is not this session's ticket (${formatTicketRef(ref)})`);
  }
  return { session, ref, ...(record.track !== undefined ? { track: record.track } : {}), worktree };
}

/** The session `command` runs in. Refuses what `workerOnRecord` refuses, and then a folder other than the top one of the worktree. */
export async function workerSelf(deps: WorkerSelfDeps, command: string): Promise<WorkerSelf> {
  const fs = deps.fs ?? nodeSafeFileSystem;
  const self = await workerOnRecord(deps, command);
  const cwd = deps.cwd ?? process.cwd();
  const [root, here] = await Promise.all([fs.realpath(self.worktree.path), fs.realpath(cwd)]);
  // A file is read from the worktree's top folder, so the command must run there too:
  // from a subfolder a plain name would name another file than the worker meant.
  if (root !== here) throw new Refusal(`${command} runs from this worker's worktree, in its top folder`);
  return self;
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Reads a file the worker wrote in its worktree, from outside the sandbox.
 * `noun` is what the file holds, for the refusals, such as "the result".
 * `file` is a plain name in the worktree's top folder: a folder in the path
 * could be swapped for a symlink between the checks and the open, and
 * O_NOFOLLOW guards only the last part. The worker cannot replace the
 * worktree itself, as it cannot write its parent. The file's real path must
 * be inside the worktree's real path; it is opened without following a
 * symlink, must be a regular file with one link and at most
 * MAX_WORKER_FILE_BYTES, and must still be the same file, inside the worktree,
 * after the open. No refusal quotes the file's text.
 */
export async function readWorkerFile(worktree: string, file: string, noun: string, fs: SafeFileSystem = nodeSafeFileSystem): Promise<string> {
  const outside = () => new Refusal(`${file} is not a file in this worker's worktree; pass the name of a file in its top folder`);
  const changed = () => new Refusal(`${file} changed while Klyro read it`);
  if (file === "" || file.includes("/") || file.includes("\\")) throw outside();
  const root = await fs.realpath(worktree);
  const requested = join(root, file);
  let real: string;
  try {
    real = await fs.realpath(requested);
  } catch {
    throw new Refusal(`${file} does not exist; write ${noun} to a file in this worker's worktree`);
  }
  if (!inside(root, real)) throw outside();
  return readVerified(
    {
      path: requested,
      real,
      maxBytes: MAX_WORKER_FILE_BYTES,
      stillAllowed: (again) => inside(root, again),
      refuse: {
        changed,
        notRegular: () => new Refusal(`${file} is not a regular file`),
        hardLinks: () => new Refusal(`${file} has other hard links; write ${noun} to a new file`),
        tooBig: () => new Refusal(`${file} is over 60,000 bytes; shorten ${noun}`),
        openFailed: (code) => new Refusal(`${file} could not be opened (${code})`),
      },
    },
    fs,
  );
}
