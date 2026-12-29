import type { Command } from "commander";
import { type ContextDeps, environmentStore, secretStore, type StoreMachine } from "../context.js";
import type { BindingTarget } from "../environments/model.js";
import type { BindingView, CommandView, EntryView } from "../environments/store.js";
import { parseRepoName } from "../github/refs.js";
import { ENV_OWNER_ONLY, refuseInSession } from "../owner-only.js";
import { InvalidRequest } from "../refusal.js";
import { parseTicketRef, type TicketRef, ticketIdentity } from "../refs.js";
import { SECRET_NAME } from "../secret-store/store.js";
import { safeText } from "../text.js";

export interface EnvIo {
  readonly out: (text: string) => void;
  /** Where the secret store is; tests pass their own. */
  readonly machine?: StoreMachine;
}

const BIND_NEEDS_PASSKEY = "Binding an environment gives workers access to its secrets, so it needs your passkey: do it under Environments on the localhost page.";

/**
 * `klyro env`: the owner lists the environments, makes them and takes away
 * from them. What gives a worker more needs a passkey signature, which only a
 * browser makes, so no command here does it.
 */
export function registerEnvCommands(program: Command, deps: ContextDeps, io: EnvIo): void {
  const store = environmentStore(deps);
  const print = (lines: readonly string[]) => io.out(lines.map((line) => `${safeText(line)}\n`).join(""));

  const group = program.command("env").description("The environments: which secrets a track's or a repo's workers may use; no worker can use one yet");
  group
    .command("list")
    .description("List the environments, and what each is bound to")
    .action(async () => {
      refuseInSession(deps.env, ENV_OWNER_ONLY);
      const { environments, bindings } = await store.list();
      print([
        ...(environments.length === 0 ? ["There are no environments."] : ["Environments:", ...environments.map(({ name, secrets }) => `  ${name}  ${secrets} ${secrets === 1 ? "secret" : "secrets"}`)]),
        ...bindingLines(bindings),
      ]);
    });

  group
    .command("show")
    .argument("<name>")
    .description("Show an environment's secrets with their hosts, never a value, its broker commands, and what it is bound to")
    .action(async (name: string) => {
      refuseInSession(deps.env, ENV_OWNER_ONLY);
      const { entries, commands, bindings } = await store.show(name);
      const stored = await secretStore(deps, io.machine)
        .list()
        .catch(() => undefined);
      print([
        `${name}:`,
        ...(entries.length === 0 ? ["  no secrets"] : entries.flatMap((entry) => entryLines(entry, stored))),
        ...commands.flatMap((command) => commandLines(command, stored)),
        ...bindingLines(bindings),
        ...(stored === undefined ? ["The secret store cannot be listed, so Klyro cannot tell whether a value is stored; `klyro secret list` says why."] : []),
      ]);
    });

  group
    .command("create")
    .argument("<name>")
    .description("Make an empty environment")
    .action(async (name: string) => {
      refuseInSession(deps.env, ENV_OWNER_ONLY);
      await store.create(name);
      print([`Made the environment ${name}.`]);
    });

  group
    .command("rm")
    .argument("<name>")
    .argument("[secret]")
    .option("--command <command>", "remove this broker command from the environment instead")
    .description("Remove an environment that nothing is bound to, or one secret or broker command from it; a secret's value stays stored")
    .action(async (name: string, secret: string | undefined, { command }: { command?: string }) => {
      refuseInSession(deps.env, ENV_OWNER_ONLY);
      if (command !== undefined) {
        if (secret !== undefined) throw new InvalidRequest("name a secret or `--command <command>`, not both; nothing was changed");
        await store.removeCommand(name, command);
        return print([`Removed the command ${command} from ${name}.`]);
      }
      if (secret === undefined) {
        await store.removeEnvironment(name);
        return print([`Removed the environment ${name}.`]);
      }
      const using = await store.removeSecret(name, secret);
      print([
        `Removed ${secret} from ${name}.`,
        ...(using.length === 0 ? [] : [`These commands of ${name} use ${secret} and keep it until you remove them too:`, ...using.map((command) => `  ${command}: \`klyro env rm ${name} --command ${command}\``)]),
      ]);
    });

  group
    .command("bind")
    .argument("[track]")
    .option("--none", "give the track's workers no environment, not even their repo's")
    .allowExcessArguments()
    .description("Bind a track to no environment on purpose")
    .action(async (text: string | undefined, options: { none?: true }, command: Command) => {
      refuseInSession(deps.env, ENV_OWNER_ONLY);
      if (options.none !== true) throw new InvalidRequest(BIND_NEEDS_PASSKEY);
      const track = text === undefined || command.args.length > 1 ? undefined : trackOf(text);
      if (track === undefined) throw new InvalidRequest("use `klyro env bind <track> --none`, with one track such as owner/repo#123");
      await store.bindNone(track);
      print([`The workers of track ${ticketIdentity(track)} get no environment.`]);
    });

  group
    .command("unbind")
    .argument("<track or repo>")
    .description("Remove the binding of a track or a repo")
    .action(async (text: string) => {
      refuseInSession(deps.env, ENV_OWNER_ONLY);
      const target = targetOf(text);
      await store.unbind(target);
      print([`Removed the binding of ${target.kind} ${target.target}.`]);
    });

  // Last: a command made after it would take extra words too, and leave them out without a word.
  group
    .allowUnknownOption()
    .allowExcessArguments()
    .action(() => {
      refuseInSession(deps.env, ENV_OWNER_ONLY);
      throw new InvalidRequest("use `klyro env list`, `show`, `create`, `rm`, `bind` or `unbind`; `klyro env --help` says what each does");
    });
}

function trackOf(text: string): TicketRef | undefined {
  try {
    return parseTicketRef(text);
  } catch {
    return undefined;
  }
}

function targetOf(text: string): BindingTarget {
  const track = trackOf(text);
  if (track !== undefined) return { kind: "track", target: ticketIdentity(track) };
  try {
    return { kind: "repo", target: parseRepoName(text) };
  } catch {
    throw new InvalidRequest(`"${safeText(text)}" is not a track or a repo: use owner/repo#123 or owner/repo`);
  }
}

const standing = (why: string | undefined): string => (why === undefined ? "signed" : `does not count: ${why}`);

function bindingLines(bindings: readonly BindingView[]): string[] {
  if (bindings.length === 0) return ["Nothing is bound."];
  return [
    "Bindings:",
    ...bindings.map(({ kind, target, environment, why }) => `  ${kind} ${target}  ${environment === null ? "none on purpose" : `${environment}  ${standing(why)}`}`),
  ];
}

/** Whether a secret has a value. `stored` is undefined when the secret store cannot be listed. */
function valueOf(secret: string, stored: readonly string[] | undefined): string {
  // A command changed by hand can name anything, which is no text for a command to copy.
  if (!SECRET_NAME.test(secret)) return "not a secret's name";
  if (stored === undefined) return "cannot tell";
  return stored.includes(secret) ? "stored" : `none stored; \`klyro secret set ${secret}\` stores one`;
}

function entryLines(entry: EntryView, stored: readonly string[] | undefined): string[] {
  return [
    `  ${entry.secret}  ${standing(entry.why)}`,
    `    hosts: ${entry.hosts.join(", ")}`,
    `    header: ${entry.header}`,
    `    prefix: ${entry.prefix === "" ? "none" : entry.prefix}`,
    `    variable: ${entry.variable}`,
    `    value: ${valueOf(entry.secret, stored)}`,
  ];
}

/** A place is named as one, since a fixed argument may read `<number>` too. */
function commandLines({ command, program, args, variables, why }: CommandView, stored: readonly string[] | undefined): string[] {
  return [
    `  command ${command}  ${standing(why)}`,
    `    program: ${program}`,
    ...(args.length === 0 ? ["    no arguments"] : args.map((arg) => (typeof arg === "string" ? `    argument: ${arg}` : `    argument the worker fills in: ${arg.prefix}<${arg.kind}>`))),
    ...variables.map(({ variable, secret }) => `    variable: ${variable}, from the secret ${secret}; value: ${valueOf(secret, stored)}`),
  ];
}
