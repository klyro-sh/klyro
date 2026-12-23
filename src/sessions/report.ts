import type { Env } from "../paths.js";
import { Refusal } from "../refusal.js";
import { SECRET_PATTERNS } from "../secrets.js";
import { checklistProblem } from "../tickets/result-checklist.js";
import type { TrackService } from "../tracks/service.js";
import { formatTicketRef } from "../refs.js";
import { nodeSafeFileSystem, type SafeFileHandle, type SafeFileSystem } from "./safe-read.js";
import { readWorkerFile, workerSelf } from "./worker-self.js";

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

/** Reads a result file the worker wrote in its worktree (`readWorkerFile` has the rules). */
export function readResultFile(worktree: string, file: string, fs: ResultFileSystem = nodeResultFileSystem): Promise<string> {
  return readWorkerFile(worktree, file, "the result", fs);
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
  const { ref, worktree } = await workerSelf({ ...deps, fs }, "klyro worker report");
  const name = formatTicketRef(ref);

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
