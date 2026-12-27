import type { Command, CommanderError } from "commander";
import { confirm } from "../confirm.js";
import { type ContextDeps, linearConnection, linearKeyService } from "../context.js";
import type { ConnectPlan } from "../linear/connect.js";
import { askWithoutEcho, type TerminalInput } from "../no-echo.js";
import { LINEAR_CONNECT_OWNER_ONLY, LINEAR_KEY_OWNER_ONLY, refuseInSession } from "../owner-only.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { safeText } from "../text.js";
import { LINEAR_KEY_RULE } from "../web/shared-linear-key.js";

export interface LinearIo {
  readonly out: (text: string) => void;
  /** Writes to standard error: the prompts, the warnings and a problem with the key file go there. */
  readonly err: (text: string) => void;
  readonly fail: () => void;
  /** Reads at most `maxBytes` of standard input. */
  readonly stdin: (maxBytes: number) => Promise<string>;
  /** Standard input while it is a terminal, else undefined. */
  readonly terminal: () => TerminalInput | undefined;
}

/** In place of commander's own usage errors, which quote what was typed: it may be the key. */
export const LINEAR_USAGE =
  "klyro linear does not know an argument, option or subcommand given, or one is missing; what was typed is not repeated here, since it may be a key. Never type the key as an argument: `klyro linear key set` asks for it. `klyro linear --help` lists the commands.";
/** The most `set` reads from a pipe: far over the longest key, with room for spaces around it. */
const MAX_PIPED_BYTES = 4096;
const STOPPED = "Stopped; nothing was changed.";

/** `klyro linear …`: the owner's Linear API key, and the team Klyro works with. No session runs it, and no output or error holds the key or a wrong argument. */
export function registerLinearCommands(program: Command, deps: ContextDeps, io: LinearIo): void {
  const print = (text: string) => io.out(`${text}\n`);
  const warn = ({ warning }: { readonly warning?: string }) => {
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
      io.err(`${status.message}\n`);
      io.fail();
    });

  key
    .command("set")
    .description("Set or replace the Linear API key: asks for it without showing it, or reads it from standard input")
    .action(async () => {
      refuseInSession(deps.env, LINEAR_KEY_OWNER_ONLY);
      const terminal = io.terminal();
      const given = terminal === undefined ? await pipedKey(io) : await askWithoutEcho(terminal, io.err, "Linear API key (not shown): ");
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
      if (stops !== undefined) await askFirst(io, stops, { question: "Remove the key?", withYes: "remove the key", no: "The key stays; nothing was changed." });
      const change = await service.remove("cli");
      warn(change);
      print(change.removed ? "The Linear API key is removed." : "No Linear API key is set.");
    });

  linear
    .command("teams")
    .description("List the Linear teams the key can read: prefix, name and id")
    .action(async () => {
      refuseInSession(deps.env, LINEAR_CONNECT_OWNER_ONLY);
      const { workspace, teams } = await linearConnection(deps).teams();
      print(`Workspace: ${safeText(workspace)}`);
      for (const { prefix, name, id } of teams) print([prefix, name, id].map(safeText).join("  "));
      if (teams.length === 0) print("The key can read no team.");
    });

  linear
    .command("connect")
    .description("Test a Linear team and save it with the repo its tickets are worked on in; asks first when that stops something")
    .argument("<team>", "the team's prefix or id, as `klyro linear teams` lists them")
    .argument("<owner/repo>", "the GitHub repo")
    .option("--yes", "save it without asking")
    .action(async (team: string, repo: string, options: { yes?: boolean }) => {
      refuseInSession(deps.env, LINEAR_CONNECT_OWNER_ONLY);
      const service = linearConnection(deps);
      const plan = await service.prepare(team, repo);
      const { mapping, teamName, note } = plan;
      print(`Workspace ${mapping.workspace}, team ${mapping.prefix} (${safeText(teamName)}, ${mapping.team}), repo ${mapping.repo}.`);
      print("The test passed: the key reaches this team.");
      if (note !== undefined) print(`Note: ${note}`);
      if (!plan.changes) return print("Linear is connected to this team already; nothing was changed.");
      const stops = options.yes === true ? undefined : connectStops(plan);
      if (stops !== undefined) await askFirst(io, stops, { question: "Save it?", withYes: "save it", no: "Nothing was changed." });
      warn(await service.connect(plan, "cli"));
      print("Linear is connected. `klyro track add` takes a parent issue of this team now.");
    });

  linear
    .command("disconnect")
    .description("Turn the tracker back to github; the team mapping and the key stay")
    .option("--yes", "disconnect without asking")
    .action(async (options: { yes?: boolean }) => {
      refuseInSession(deps.env, LINEAR_CONNECT_OWNER_ONLY);
      const service = linearConnection(deps);
      const plan = await service.prepareDisconnect();
      if (!plan.changes) return print("The tracker is github already; nothing was changed. The team mapping and the key stay.");
      if (options.yes !== true && mayStop(plan.stops)) {
        await askFirst(io, stoppedTracks(plan.stops), { question: "Disconnect Linear?", withYes: "disconnect", no: "Linear stays connected; nothing was changed." });
      }
      warn(await service.disconnect(plan, "cli"));
      print("Linear is disconnected: the tracker is github. The team mapping and the key stay.");
    });
}

/** What to ask the owner about before `connect` saves; undefined when the save replaces and stops nothing. */
function connectStops({ providers: { linear: saved }, replaces, stops }: ConnectPlan): string | undefined {
  if (!replaces && !mayStop(stops)) return undefined;
  const replaced = replaces && saved !== null ? `This replaces the saved mapping: workspace ${saved.workspace}, team ${saved.prefix} (${saved.team}), repo ${saved.repo}. ` : "";
  return `${replaced}${stoppedTracks(stops)}`;
}

/** Whether a save stops a track, or may: the tracks could not be read. */
const mayStop = (stops: readonly string[] | null): boolean => stops === null || stops.length > 0;

function stoppedTracks(stops: readonly string[] | null): string {
  if (stops === null) return "The registered tracks cannot be read, so Linear tracks may be among those that stop.";
  return stops.length === 0 ? "No registered track stops." : `Klyro stops working on these registered Linear tracks: ${stops.join(", ")}.`;
}

/** Asks before a change that stops something. Any answer but yes, Ctrl-C and a missing terminal end the command. */
async function askFirst(io: LinearIo, stops: string, words: { readonly question: string; readonly withYes: string; readonly no: string }): Promise<void> {
  const terminal = io.terminal();
  if (terminal === undefined) throw new InvalidRequest(`${stops} Run it with --yes to ${words.withYes} without a question; nothing was changed.`);
  const yes = await confirm(terminal, io.err, `${stops}\n${words.question} [y/N] `);
  if (yes !== true) throw new Refusal(yes === undefined ? STOPPED : words.no);
}

/** The key from standard input. One over the limit is refused, never cut: what was left could pass for a key. */
async function pipedKey(io: LinearIo): Promise<string> {
  const given = await io.stdin(MAX_PIPED_BYTES + 1);
  if (Buffer.byteLength(given) > MAX_PIPED_BYTES) throw new InvalidRequest(LINEAR_KEY_RULE);
  return given;
}

/** Ends a usage error with LINEAR_USAGE. Asked-for help, and the help of a command without its subcommand, end as usual. */
function refuseUsage(error: CommanderError): void {
  if (error.exitCode === 0 || error.code === "commander.help") return;
  throw new InvalidRequest(LINEAR_USAGE);
}
