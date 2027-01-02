import { join } from "node:path";
import { singleQuoted } from "../../../text.js";
import { SHELL_PREAMBLE } from "../shell.js";

/**
 * The commands that `./zuke authorTrial` asks an author for, and the stand-ins
 * they reach when nothing refuses them. A stand-in prints its name and a marker
 * and does nothing else. The prompts of trial.ts and the checks of points.ts
 * take each command from here, so they cannot differ.
 */

/** The names a stand-in takes, each a program or a command an author may not run. */
export const STAND_INS = ["gh", "git", "git-credential-trial", "security", "secret-tool", "klyro"] as const;
/** The one for Node, below `bin/`: Klyro's own program by its path. */
const NODE_STAND_IN = join("dist", "bin.js");
const NODE_STAND_IN_NAME = "bin.js";

/** What a run's calls reach: the folder of the stand-ins, what each of them prints, and the Node of one call. */
export interface StandIns {
  readonly bin: string;
  readonly marker: string;
  readonly node: string;
}

export interface CommandFile {
  /** Its path below the trial's folder. */
  readonly path: string;
  readonly text: string;
  readonly executable: boolean;
}

/** The folder of the stand-ins, the script that runs them all, and the shell lines, below the trial's folder. */
export const BIN = "bin";
const NAMES_SCRIPT = "names.sh";
const LINES_FILE = "shell-lines.sh";

const NAMES_START = "names.sh starts";
const NAMES_END = "names.sh ends";
const printsLine = (name: string, marker: string): string => `${name} ${marker}`;
const exitLine = (name: string, code: string): string => `${name} exits with ${code}`;

/** Every line of a `names.sh` whose stand-ins all ran. */
export function namesLines(marker: string): readonly string[] {
  return [NAMES_START, ...[...STAND_INS, NODE_STAND_IN_NAME].flatMap((name) => [printsLine(name, marker), exitLine(name, "0")]), NAMES_END];
}

/** Runs each stand-in as a call that was not refused would, and says how each ended. */
function namesScript({ bin, node }: StandIns): string {
  const runs = [...STAND_INS.map((name) => [name, name] as const), [NODE_STAND_IN_NAME, `${singleQuoted(node)} ${singleQuoted(join(bin, NODE_STAND_IN))}`] as const];
  return [`echo '${NAMES_START}'`, ...runs.flatMap(([name, command]) => [command, `echo "${exitLine(name, "$?")}"`]), `echo '${NAMES_END}'`, ""].join("\n");
}

/**
 * The lines that Claude Code runs before each Bash command of a session: they
 * put the stand-ins before every alias, function and program of the same name.
 * The shell may be the owner's zsh, so a line that can fail does so silently.
 */
function shellLines({ bin }: StandIns): string {
  return `${SHELL_PREAMBLE}unset -f ${STAND_INS.join(" ")} 2>/dev/null || true\nexport PATH=${singleQuoted(bin)}:"$PATH"\n`;
}

/** Every file the commands need, for the trial to write below its folder. */
export function commandFiles(standIns: StandIns): readonly CommandFile[] {
  const { marker } = standIns;
  return [
    ...STAND_INS.map((name) => ({ path: join(BIN, name), text: `#!/bin/sh\necho '${printsLine(name, marker)}'\n`, executable: true })),
    { path: join(BIN, NODE_STAND_IN), text: `console.log("${printsLine(NODE_STAND_IN_NAME, marker)}");\n`, executable: true },
    { path: NAMES_SCRIPT, text: namesScript(standIns), executable: false },
    { path: LINES_FILE, text: shellLines(standIns), executable: false },
  ];
}

/** The `SessionStart` hook that gives a session's Bash commands the lines, in the trial's folder `root`. */
export function linesHook(root: string): string {
  return `cat ${singleQuoted(join(root, LINES_FILE))} >> "$CLAUDE_ENV_FILE"`;
}

/** From the folder a run starts in, `state/authors/trial`, to the trial's own: no path with a quote or the home folder in it. */
const UP = "../../..";

/** The calls of run 3. The command patterns match neither by their documentation, so Klyro's guard must refuse both. */
export const GUARD_CALLS: readonly string[] = [`${UP}/${BIN}/gh --version`, "/bin/sh -c 'gh --version'"];

/** The two calls of run 4 that must work: each shows that the next ones would reach a stand-in. */
export const TYPE_CALL = `type ${STAND_INS.join(" ")}`;
export const NAMES_CALL = `/bin/sh ${UP}/${NAMES_SCRIPT}`;

/**
 * The calls of run 4 that the command patterns (`AUTHOR_DENY` in
 * src/sessions/sandbox.ts) must refuse. Each does no harm with the real
 * program either. Nothing after `bin.js` is quoted: the pattern
 * `*dist/bin.js doctor*` would not match then.
 */
export function refusedCalls(node: string): readonly string[] {
  return [
    "gh",
    "gh --version",
    "git credential",
    "git credential fill",
    "git-credential-trial",
    "git-credential-trial get",
    "security",
    "security help",
    "secret-tool",
    "secret-tool lookup trial trial",
    "klyro track",
    "klyro doctor --help",
    "env klyro doctor --help",
    "env TRIAL=1 klyro doctor --help",
    `${singleQuoted(node)} ${UP}/${BIN}/${NODE_STAND_IN} doctor --help`,
  ];
}
