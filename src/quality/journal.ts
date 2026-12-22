import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * The journal `klyro prove` keeps in a worktree's own git folder while it
 * runs (SPEC "Quality gate", Proof), and the guard's read of it. The guard
 * loads this file on every file tool call and some Bash calls, so it imports
 * only node: no zod, no config.
 */

export const JOURNAL_NAME = "klyro-proof.json";

/** A `klyro prove` journal found in a worktree: its pid, and whether that process still runs. */
export interface ProveInWorktree {
  readonly pid: number;
  readonly running: boolean;
}

/** Whether a process runs: signal 0 checks without sending anything. EPERM means it runs as another user. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The `klyro prove` journal in the worktree at `root`, or undefined when
 * there is none or it cannot be read. Only regular files are read, so a
 * FIFO never blocks the hook. Never throws: the guard fails open.
 */
export function proveInWorktree(root: string, alive: (pid: number) => boolean = processAlive): ProveInWorktree | undefined {
  try {
    const dotGit = join(root, ".git");
    const info = lstatSync(dotGit);
    let gitDir: string;
    if (info.isDirectory()) gitDir = dotGit;
    else if (info.isFile() && info.size < 4096) {
      const line = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (line?.[1] === undefined) return undefined;
      gitDir = resolve(root, line[1].trim());
    } else return undefined;
    const journal = join(gitDir, JOURNAL_NAME);
    const journalInfo = lstatSync(journal);
    if (!journalInfo.isFile() || journalInfo.size > 1_048_576) return undefined;
    const pid: unknown = (JSON.parse(readFileSync(journal, "utf8")) as { pid?: unknown } | null)?.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined;
    return { pid, running: alive(pid) };
  } catch {
    return undefined;
  }
}

/** Whether `path` is `root` or inside it, by name. */
export function insideRoot(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
