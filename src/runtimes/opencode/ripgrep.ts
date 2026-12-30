import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { type Clock, systemClock } from "../../clock.js";
import { runSandboxed, SANDBOX_NOT_FOUND, type SandboxedRun } from "../../platform/process-sandbox.js";
import { withRunFolder } from "../../run-folder.js";
import { DEFAULT_TEMP_ROOTS, placeInRoots, safeCommand, safePath, sessionWritableRoots } from "../../runtime-command.js";
import { safeText } from "../../text.js";

/**
 * The search for an `rg` that starts in the sandbox Klyro supplies, for an
 * OpenCode run with a folder to read (SPEC.md "OpenCode"). OpenCode's own copy
 * lies in a folder the run can write, and macOS starts nothing from there.
 * Nothing uses the search yet.
 */

export interface RipgrepSearch {
  /** The `PATH` to search, which a session can have set. */
  readonly path: string | undefined;
  /** The account's home folder. */
  readonly home: string;
  readonly stateDir: string;
  /** The session's folder. */
  readonly cwd: string;
  /** `sessions.sandbox.writable`. */
  readonly writable: readonly string[];
  /** For the whole search. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

/** What a test replaces. */
export interface RipgrepDeps {
  readonly runSandboxed?: typeof runSandboxed;
  readonly clock?: Pick<Clock, "now">;
  readonly platform?: NodeJS.Platform;
  /** The temp folders a session can write. */
  readonly tempRoots?: readonly string[];
}

export type RipgrepFound =
  /** The program and the libraries the sandbox must open for it, all by their real paths. */
  | { readonly file: string; readonly libraries: readonly string[] }
  | { readonly reason: string };

const RUN_MS = 15_000;
const MAX_LIBRARIES = 10;
/** The line of macOS's loader. A longer path than the system opens is no path. */
const MISSING_LIBRARY = /^dyld\[\d+\]: Library not loaded: (.{1,1024})$/m;
/** What the sandbox gives as `stderr` when its own program is missing. */
const SANDBOX_MISSING = /^(?:bwrap|\/usr\/bin\/sandbox-exec|\/(?:.*\/)?bwrap): not found$/;

const NOT_FOUND = "rg (ripgrep) was not found on PATH outside the folders a session can write; install ripgrep";
const NOT_TRIED = "Klyro could not try rg in its sandbox; klyro doctor says whether the sandbox works";
const STOPPED = "the search for rg was stopped";

/** Whether a run in the sandbox did not begin because the sandbox's own program is missing. */
export function sandboxMissing({ code, stderr }: Pick<SandboxedRun, "code" | "stderr">): boolean {
  return code === SANDBOX_NOT_FOUND && SANDBOX_MISSING.test(stderr);
}

/**
 * The owner's own `rg`, never one a session could have planted, with the
 * libraries it needs, once it has started in the sandbox; or why there is
 * none. It never runs outside the sandbox. Never throws, and a reason quotes
 * nothing `rg` printed but the path of a library.
 */
export async function findRipgrep(search: RipgrepSearch, deps: RipgrepDeps = {}): Promise<RipgrepFound> {
  const { path, home, stateDir, cwd, writable, timeoutMs, signal } = search;
  const { clock = systemClock, tempRoots = DEFAULT_TEMP_ROOTS } = deps;
  const deadline = clock.now() + timeoutMs;
  try {
    signal?.throwIfAborted();
    const roots = await sessionWritableRoots({ cwd, stateDir, home, tempRoots, writable });
    const found = await safeCommand("rg", await safePath(path, roots), roots, "");
    // The texts of safeCommand name a setting that rg does not have.
    if ("reason" in found) return { reason: NOT_FOUND };
    // What was tried is what the caller gets, so its links are followed once, here, and the place they lead to is checked.
    const file = await realpath(found.file);
    if ((await placeInRoots(file, roots)) !== undefined) return { reason: NOT_FOUND };
    return await withRunFolder(stateDir, "opencode", (folder) => tryUntilItStarts(file, folder, roots, deadline, signal, { ...deps, clock }));
  } catch {
    // The error could quote what was given. An abort is one of them.
    return { reason: signal?.aborted === true ? STOPPED : NOT_TRIED };
  }
}

/** Starts `rg --version` in the sandbox, each time with one more library that macOS's loader asked for. Throws on an abort. */
async function tryUntilItStarts(
  file: string,
  folder: string,
  roots: readonly string[],
  deadline: number,
  signal: AbortSignal | undefined,
  { runSandboxed: runIn = runSandboxed, clock, platform = process.platform }: RipgrepDeps & { readonly clock: Pick<Clock, "now"> },
): Promise<RipgrepFound> {
  const rg = safeText(file);
  const tooSlow = { reason: `${rg} did not start in Klyro's sandbox within the time limit` };
  const noStart = { reason: `${rg} did not start in Klyro's sandbox; install ripgrep from your system's package manager or its own release` };
  const libraries: string[] = [];
  for (;;) {
    signal?.throwIfAborted();
    const left = deadline - clock.now();
    if (left <= 0) return tooSlow;
    const run = await runIn(
      { read: [folder], write: [], execute: [file, ...libraries] },
      {
        program: file,
        args: ["--version"],
        cwd: folder,
        env: { HOME: folder, PATH: "/usr/bin:/bin" },
        timeoutMs: Math.min(RUN_MS, left),
        ...(signal === undefined ? {} : { signal }),
      },
    );
    signal?.throwIfAborted();
    if (run.timedOut) return tooSlow;
    if (run.code === 0 && run.stdout.startsWith("ripgrep ")) return { file, libraries };
    if (sandboxMissing(run)) return { reason: NOT_TRIED };
    const named = platform === "darwin" ? MISSING_LIBRARY.exec(run.stderr)?.[1] : undefined;
    if (named === undefined || libraries.length === MAX_LIBRARIES) return noStart;
    const library = await checkedLibrary(named, roots, libraries);
    if ("problem" in library) return { reason: `${rg} needs the library ${safeText(named)}, ${library.problem}` };
    libraries.push(library.real);
  }
}

/** The real path of a library the loader named, or why the sandbox may not open it. The name is only a request: a hostile `rg` could have printed it. */
async function checkedLibrary(named: string, roots: readonly string[], known: readonly string[]): Promise<{ readonly real: string } | { readonly problem: string }> {
  if (!isAbsolute(named)) return { problem: "which is not an absolute path" };
  if ((await placeInRoots(named, roots)) !== undefined) return { problem: "which leads through a folder a session can write" };
  const real = await realpath(named).catch(() => undefined);
  if (real === undefined) return { problem: "which does not exist or cannot be opened" };
  if (known.includes(real)) return { problem: "which did not load though the sandbox opened it" };
  return { real };
}
