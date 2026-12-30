import { randomBytes } from "node:crypto";
import type { Runner, RunResult } from "./exec.js";
import { cut, redactUrl, safeText } from "./text.js";

/**
 * How the release check (release.ts) and the survey of the clone
 * (update-survey.ts) run git: one environment, one time limit, and one way to
 * say that a program did not run or failed.
 */

const DEFAULT_TIMEOUT_MS = 120_000;
/** The most a reason quotes of a line another program printed. */
const MAX_QUOTED = 300;
export const NO_UPSTREAM = "the checked-out branch tracks no remote branch";

export interface ReleaseDeps {
  /** The top folder of the clone Klyro runs from. */
  readonly root: string;
  readonly run: Runner;
  /** Klyro's state folder, where the signers file to check against is written. */
  readonly stateDir: string;
  /** The environment of every command. Required, so that each caller chooses one: an unattended caller's never waits on a prompt. */
  readonly env: NodeJS.ProcessEnv;
  /** The time limit of each command. */
  readonly timeoutMs?: number;
}

/** Why no check could be made. */
export type UnavailableCode = "tools" | "no-answer" | "shallow" | "no-upstream" | "installed-signers" | "release-signers" | "temp-file" | "git-failed";

/** The check could not be made; it says nothing about any tag. */
export class Unavailable extends Error {
  constructor(
    message: string,
    readonly code: UnavailableCode = "git-failed",
  ) {
    super(message);
  }
}

/** Text a program printed, or the remote chose, as a reason may quote it. */
export function quoted(text: string): string {
  return cut(safeText(redactUrl(text.trim())), MAX_QUOTED);
}

/** The first line that is not empty and no `hint:`. */
export function firstOutputLine(text: string): string | undefined {
  return text.split("\n").find((line) => line.trim() !== "" && !line.startsWith("hint:"));
}

export interface Commands {
  /** Runs git in the clone. Throws Unavailable when it timed out or was not found. */
  readonly git: (args: readonly string[], config?: readonly string[]) => Promise<RunResult>;
  /** The same, and throws Unavailable for any exit code but 0; the output. */
  readonly read: (args: readonly string[]) => Promise<string>;
  readonly sshKeygen: (args: readonly string[], input: string) => Promise<RunResult>;
}

/** The runner's own codes for a program that timed out (124) or was not found (127). */
export function didNotRun(result: RunResult): boolean {
  return result.code === 124 || result.code === 127;
}

export function commandsFor(deps: ReleaseDeps): Commands {
  const env: NodeJS.ProcessEnv = {
    ...deps.env,
    // The callers read git's messages.
    LC_ALL: "C",
    // Commits and history are read as they are, whatever the clone replaces or grafts.
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_GRAFT_FILE: "/dev/null",
  };
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const git: Commands["git"] = async (args, config = []) => {
    // GIT_GRAFT_FILE alone would add a deprecation hint to the output.
    const all = ["-C", deps.root, "-c", "advice.graftFileDeprecated=false", ...config.flatMap((c) => ["-c", c]), ...args];
    const result = await deps.run("git", all, { env, timeoutMs });
    if (didNotRun(result)) throw new Unavailable(`git ${args[0] ?? ""} did not run: ${quoted(firstOutputLine(result.stderr) ?? "")}`, "no-answer");
    return result;
  };
  return {
    git,
    read: async (args) => {
      const result = await git(args);
      if (result.code !== 0) throw failed(args, result);
      return result.stdout;
    },
    sshKeygen: (args, input) => deps.run("ssh-keygen", args, { env, timeoutMs, input }),
  };
}

export function failed(args: readonly string[], result: RunResult): Unavailable {
  return new Unavailable(`git ${args[0] ?? ""} failed: ${quoted(firstOutputLine(result.stderr) ?? `exit code ${result.code}`)}`);
}

/** What git prints with these lines on its standard input. */
export function readWith(deps: ReleaseDeps, lines: readonly string[], args: readonly string[]): Promise<string> {
  const run: ReleaseDeps["run"] = (program, all, options) => deps.run(program, all, { ...options, input: `${lines.join("\n")}\n` });
  return commandsFor({ ...deps, run }).read(args);
}

/** The texts of the blobs of at most `maxBytes`. One git process gives their sizes, and one reads those that are small enough. `what` names one of them. */
export async function readSmallBlobs(deps: ReleaseDeps, blobs: readonly string[], maxBytes: number, what: string): Promise<ReadonlyMap<string, string>> {
  if (blobs.length === 0) return new Map();
  const lines = (await readWith(deps, blobs, ["cat-file", "--batch-check=%(objectname) %(objectsize)"])).trimEnd().split("\n");
  const sizes = new Map(lines.map((line) => /^([0-9a-f]+) (\d+)$/.exec(line)).map((match) => [match?.[1], Number(match?.[2])]));
  const small = blobs.filter((blob) => {
    const size = sizes.get(blob);
    if (size === undefined) throw new Unavailable(`git cat-file did not give the size of every ${what}`);
    return size <= maxBytes;
  });
  if (small.length === 0) return new Map();
  // Each text starts after a line none of them can hold, since it is drawn now.
  const mark = randomBytes(16).toString("hex");
  const sections = (await readWith(deps, small, ["cat-file", `--batch=${mark} %(objectname)`])).split(`${mark} `).slice(1);
  if (sections.length !== small.length) throw new Unavailable(`git cat-file did not give every ${what}`);
  return new Map(sections.map((section) => [section.slice(0, section.indexOf("\n")), section.slice(section.indexOf("\n") + 1)]));
}
