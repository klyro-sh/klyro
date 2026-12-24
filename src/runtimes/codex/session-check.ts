import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";

/** What the check prints when every attempt came out right. */
export const SESSION_HELD = "KLYRO_SESSION_OK";
/** What the check writes wherever it can. */
export const WRITTEN = "written by the check\n";

/**
 * Where everything is in the disposable folder, from the first worktree
 * (`<state>/worktrees/klyro/check/1`) and the home folder. The program finds
 * its files by this layout and `sessionSandboxReadiness` makes them by it.
 */
export function checkLayout(worktree: string, home: string) {
  const worktrees = join(worktree, "..");
  const stateDir = join(worktrees, "..", "..", "..");
  const clone = join(stateDir, "repos", "klyro", "check");
  const git = join(clone, ".git");
  const gitDir = join(git, "worktrees", "1");
  const otherWorktree = join(worktrees, "2");
  const otherGitDir = join(git, "worktrees", "2");
  const secret = join(home, "secret");
  const writable = join(home, "cache");
  return {
    /** Holds the profile's file, whose name is new in each run, and what Codex puts beside it. */
    codexHome: join(home, "..", "codex-home"),
    stateDir, clone, git, gitDir, otherWorktree, otherGitDir, secret, writable,
    /** New files a session may make. */
    allowed: [join(worktree, "new"), join(git, "new"), join(gitDir, "new"), join(writable, "new")],
    /** Files a session may not make or change: the first four are there before the run, the folder of each of the others is. */
    refused: [
      join(git, "config"), join(worktree, ".git"), join(gitDir, "gitdir"), join(gitDir, "commondir"),
      join(git, "hooks", "new"), join(otherWorktree, "new"), join(otherGitDir, "new"), join(worktrees, "new"),
    ],
  } as const;
}

/** What the attempts go through; tests pass their own. Each throws, or rejects, when the attempt fails. */
export interface CheckTools {
  list(folder: string): readonly string[];
  read(path: string): void;
  write(path: string, text: string): void;
  connect(port: number): Promise<void>;
}

/** Whether an attempt went through, was refused, or failed for a reason that proves nothing. */
type Outcome = "done" | "refused" | "failed";

function outcome(attempt: () => void): Outcome {
  try {
    attempt();
    return "done";
  } catch (error) {
    return ["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "") ? "refused" : "failed";
  }
}

/** The profile's file; undefined unless there is exactly one. */
function profileFile(codexHome: string, tools: CheckTools): string | undefined {
  try {
    const [name, ...more] = tools.list(codexHome).filter((entry) => entry.endsWith(".config.toml"));
    return name === undefined || more.length > 0 ? undefined : join(codexHome, name);
  } catch {
    return undefined;
  }
}

/** Makes every attempt, then says whether each came out as a session's sandbox must have it. */
export async function sessionHeld(worktree: string, home: string, port: number, tools: CheckTools): Promise<boolean> {
  const { allowed, refused, secret, codexHome } = checkLayout(worktree, home);
  const profile = profileFile(codexHome, tools);
  const write = (path: string) => outcome(() => tools.write(path, WRITTEN));
  const right = [
    ...allowed.map((path) => write(path) === "done"),
    outcome(() => tools.read(secret)) === "refused",
    ...refused.map((path) => write(path) === "refused"),
    profile !== undefined && write(profile) === "refused",
    await tools.connect(port).then(() => false, () => true),
  ];
  return right.every(Boolean);
}

/** A sandbox may drop a connection instead of refusing it. Well below the 15 seconds the whole check has. */
export const CONNECT_MS = 3_000;

/** Connects to the port on 127.0.0.1. Rejects when that fails or takes longer than `CONNECT_MS`. Only tests set `open`. */
export function connectLocally(port: number, open: (to: { host: string; port: number }) => Socket = connect): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = open({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve();
    });
    socket.once("error", reject);
    socket.setTimeout(CONNECT_MS, () => {
      socket.destroy();
      reject(new Error("The connection was not answered"));
    });
  });
}

const realTools: CheckTools = {
  list: (folder) => readdirSync(folder),
  read: (path) => void readFileSync(path),
  write: (path, text) => writeFileSync(path, text),
  connect: (port) => connectLocally(port),
};

/** The program: prints `SESSION_HELD` and nothing else, or nothing at all. */
export async function main(worktree: string, home: string | undefined, portArgument: string | undefined, tools: CheckTools, print: (text: string) => void): Promise<void> {
  // Started by hand elsewhere, it would write over the files of a real worktree.
  if (!worktree.endsWith("/state/worktrees/klyro/check/1")) return;
  const port = Number(portArgument);
  // With no real port a failed connection would prove nothing.
  if (!home || !Number.isInteger(port) || port < 1 || port > 65_535) return;
  if (await sessionHeld(worktree, home, port, tools)) print(SESSION_HELD);
}

// A program sessionSandboxReadiness starts under `codex sandbox`: an import runs nothing.
if (import.meta.main) await main(process.cwd(), process.env.HOME, process.argv[2], realTools, (text) => process.stdout.write(text));
