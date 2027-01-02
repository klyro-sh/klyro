import { type BrokerLookupDeps, sessionCommands } from "../broker.js";
import { parseAllowlist } from "../egress/allowlist.js";
import { placeholderOf } from "../egress/injection.js";
import { countingSecrets } from "../egress/serve-secrets.js";
import { type EgressFileRead, readEgressFile } from "../egress/session-file.js";
import { isPlaceKind } from "../environments/model.js";
import type { EnvironmentCommand, EnvironmentStore, TicketEnvironment } from "../environments/store.js";
import { Refusal } from "../refusal.js";
import { ticketIdentity } from "../refs.js";
import { commandText } from "../text.js";
import { PLACE_WORDS, type PlaceKind } from "../web/shared-environments.js";
import { reaches } from "./session-secrets.js";
import type { WorkerSelf } from "./worker-self.js";

/**
 * What `klyro worker secrets` tells a worker of its secrets and its broker
 * commands (SPEC.md "Placeholders", "Broker commands"): how to use each, from
 * the session's own record and egress file and the owner's environments. It
 * never opens the secret store, so it knows no value, and not whether a
 * command's secret has one.
 */

export interface WorkerSecret {
  readonly name: string;
  readonly variable: string;
  readonly placeholder: string;
  readonly header: string;
  readonly prefix: string;
  readonly hosts: readonly string[];
  /** Those of `hosts` that the session's own list does not allow. */
  readonly closedHosts: readonly string[];
}

/** A broker command that `klyro worker run` takes now. */
export interface WorkerCommand {
  readonly name: string;
  readonly program: string;
  /** As signed: a text, or a place with the fixed text before it. */
  readonly args: EnvironmentCommand["args"];
  /** The kinds of the places, in order. */
  readonly places: readonly PlaceKind[];
  /** The names of the secrets the program gets, sorted, each once. */
  readonly secrets: readonly string[];
}

export interface WorkerSecrets {
  readonly secrets: readonly WorkerSecret[];
  /** The names the session started with whose entries do not count now. */
  readonly notUsable: readonly string[];
  /** Sorted by name, as `commandsNotUsable` is. */
  readonly commands: readonly WorkerCommand[];
  /** The names of the environment's broker commands that do not count now. */
  readonly commandsNotUsable: readonly string[];
}

/** The secrets and broker commands of `self`'s session. Throws when its file is bad or the environments cannot be read, so that neither looks like a session without them. */
export async function workerSecrets(deps: BrokerLookupDeps, self: Pick<WorkerSelf, "session" | "ref" | "track">): Promise<WorkerSecrets> {
  const file = await readEgressFile(deps.stateDir, self.session);
  const environments = readOnce(deps.environments);
  const secrets = await secretsOf(file, environments);
  const { commands, refusedCommands } = await sessionCommands({ ...deps, environments }, self, file);
  return { ...secrets, commands: commands.map(commandOf).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)), commandsNotUsable: refusedCommands.map(({ command }) => command).sort() };
}

/** The same environments, read once for each track and repo, so that the secrets and the commands of one listing come from one state of the file. */
function readOnce(environments: Pick<EnvironmentStore, "forTicket">): Pick<EnvironmentStore, "forTicket"> {
  const reads = new Map<string, Promise<TicketEnvironment>>();
  return {
    forTicket: (track, repo) => {
      const key = `${ticketIdentity(track)} ${repo}`;
      const read = reads.get(key) ?? environments.forTicket(track, repo);
      reads.set(key, read);
      return read;
    },
  };
}

async function secretsOf(file: EgressFileRead, environments: Pick<EnvironmentStore, "forTicket">): Promise<Pick<WorkerSecrets, "secrets" | "notUsable">> {
  if (file.kind === "bad") throw new Refusal(`this session's egress file is bad (${file.reason}), so Klyro cannot tell which secrets it has; ask your manager with \`klyro worker ask\``);
  if (file.kind === "missing" || file.secrets === undefined) return { secrets: [], notUsable: [] };
  const counting = await countingSecrets(file.secrets, environments);
  const allowed = parseAllowlist(file.hosts);
  return {
    secrets: counting.map(({ secret, variable, header, prefix, hosts }) => ({
      name: secret,
      variable,
      placeholder: placeholderOf(secret),
      header,
      prefix,
      hosts,
      closedHosts: hosts.filter((host) => !reaches(allowed, host)),
    })),
    notUsable: file.secrets.names.filter((name) => !counting.some(({ secret }) => secret === name)),
  };
}

const commandOf = ({ command, program, args, variables }: EnvironmentCommand): WorkerCommand => ({
  name: command,
  program,
  args,
  // A command counts only while each of its kinds is one of these, so none is left out.
  places: args.flatMap((arg) => (typeof arg !== "string" && isPlaceKind(arg.kind) ? [arg.kind] : [])),
  secrets: [...new Set(variables.map(({ secret }) => secret))].sort(),
});

function secretLines({ name, variable, placeholder, header, prefix, hosts, closedHosts }: WorkerSecret): string[] {
  const shown = hosts.map((host) => (closedHosts.includes(host) ? `${host} (closed for this session; ask your manager)` : host));
  return [`${name}: ${variable}=${placeholder}`, `  send it as ${header}: ${prefix === "" ? "" : `${prefix} `}$${variable}`, `  to ${shown.join(", ")}`];
}

function commandLines({ name, program, args, places }: WorkerCommand): string[] {
  return [
    [`${name}: klyro worker run ${name}`, ...places.map((kind) => `<${kind}>`)].join(" "),
    ...places.map((kind, i) => `  ${i + 1}. <${kind}>: ${PLACE_WORDS[kind]}`),
    `  runs ${commandText([program, ...args.map((arg) => (typeof arg === "string" ? arg : `${arg.prefix}<${arg.kind}>`))])}`,
  ];
}

const notUsableLine = (name: string): string => `${name}: not usable now; ask your manager with \`klyro worker ask\``;

/** The same as the plain listing has it. */
export function workerSecretsLines({ secrets, notUsable, commands, commandsNotUsable }: WorkerSecrets): string[] {
  const lines = [...secrets.flatMap(secretLines), ...notUsable.map(notUsableLine), ...commands.flatMap(commandLines), ...commandsNotUsable.map(notUsableLine)];
  return lines.length === 0 ? ["This session has no secrets."] : lines;
}
