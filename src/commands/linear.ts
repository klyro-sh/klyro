import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import type { Command, CommanderError } from "commander";
import { type ContextDeps, linearKeyService } from "../context.js";
import type { LinearKeyChange } from "../linear/key.js";
import { askWithoutEcho, type TerminalInput } from "../no-echo.js";
import { LINEAR_KEY_OWNER_ONLY, refuseInSession } from "../owner-only.js";
import { InvalidRequest, Refusal } from "../refusal.js";

export interface LinearIo {
  readonly out: (text: string) => void;
  /** Writes to standard error: the prompts and warnings go there. */
  readonly err: (text: string) => void;
  readonly fail: () => void;
  /** Reads standard input to its end. */
  readonly stdin: () => Promise<string>;
  /** Standard input while it is a terminal, else undefined. */
  readonly terminal: () => TerminalInput | undefined;
}

/** In place of commander's own usage errors, which quote what was typed: it may be the key. */
export const LINEAR_USAGE =
  "klyro linear does not know an argument, option or subcommand given; it is not repeated here, since it may be a key. Never type the key as an argument: `klyro linear key set` asks for it. `klyro linear key --help` lists the commands.";
const STOPPED = "Stopped; nothing was changed.";

/** `klyro linear …`: the owner's Linear API key. No session runs it, and no output or error holds the key. */
export function registerLinearCommands(program: Command, deps: ContextDeps, io: LinearIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const warn = ({ warning }: LinearKeyChange) => {
    if (warning !== undefined) io.err(`warning: ${warning}\n`);
  };

  // The commands below take both settings over from the group.
  const linear = program
    .command("linear")
    .description("Set up the Linear tracker on this machine")
    .configureOutput({ outputError: () => {} })
    .exitOverride(refuseUsage);
  const key = linear.command("key").description("Set, replace and remove the Linear API key; its value is never shown");

  key
    .command("status")
    .description("Say whether a usable Linear API key is set")
    .action(() => {
      refuseInSession(deps.env, LINEAR_KEY_OWNER_ONLY);
      const status = linearKeyService(deps).status();
      if (status.state === "set") return print("A Linear API key is set.");
      if (status.state === "none") return print("No Linear API key is set. `klyro linear key set` sets one.");
      print(status.message);
      io.fail();
    });

  key
    .command("set")
    .description("Set or replace the Linear API key: asks for it without showing it, or reads it from standard input")
    .action(async () => {
      refuseInSession(deps.env, LINEAR_KEY_OWNER_ONLY);
      const terminal = io.terminal();
      const given = terminal === undefined ? await io.stdin() : await askWithoutEcho(terminal, io.err, "Linear API key (not shown): ");
      if (given === undefined) throw new Refusal(STOPPED);
      warn(await linearKeyService(deps).set(given, "cli"));
      print("The Linear API key is set.");
    });

  key
    .command("remove")
    .description("Remove the Linear API key; asks first while Linear is the tracker")
    .option("--yes", "remove it without asking")
    .action(async (options: { yes?: boolean }) => {
      refuseInSession(deps.env, LINEAR_KEY_OWNER_ONLY);
      const service = linearKeyService(deps);
      const stops = options.yes !== true && service.exists() ? await service.removalStops() : undefined;
      if (stops !== undefined) {
        const terminal = io.terminal();
        if (terminal === undefined) throw new InvalidRequest(`${stops} Run it with --yes to remove the key without a question; nothing was changed.`);
        if (!(await confirm(terminal, io.err, `${stops}\nRemove the key? [y/N] `))) throw new Refusal("The key stays; nothing was changed.");
      }
      const change = await service.remove("cli");
      warn(change);
      print(change.removed ? "The Linear API key is removed." : "No Linear API key is set.");
    });
}

/** Ends a usage error with LINEAR_USAGE. Asked-for help, and the help of a command without its subcommand, end as usual. */
function refuseUsage(error: CommanderError): void {
  if (error.exitCode === 0 || error.code === "commander.help") return;
  throw new InvalidRequest(LINEAR_USAGE);
}

/** Asks a yes or no question at the terminal, no unless the owner says yes. Ctrl-C and Ctrl-D stop the command. */
async function confirm(input: TerminalInput, write: (text: string) => void, question: string): Promise<boolean> {
  const output = new Writable({
    write: (chunk, _encoding, done) => {
      write(String(chunk));
      done();
    },
  });
  // As a terminal, readline gets Ctrl-C as a key; else it would end the process with a signal.
  const rl = createInterface({ input, output, terminal: true });
  try {
    const stopped = new Promise<undefined>((resolve) => {
      rl.on("SIGINT", () => rl.close());
      rl.on("close", () => resolve(undefined));
    });
    const asked = rl.question(question);
    // Closing may reject the pending question; `stopped` has answered by then.
    asked.catch(() => {});
    const answer = await Promise.race([asked, stopped]);
    if (answer === undefined) {
      write("\n");
      throw new Refusal(STOPPED);
    }
    return /^y(?:es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}
