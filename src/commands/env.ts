import type { Command } from "commander";
import { type ContextDeps, environmentStore, secretStore } from "../context.js";
import type { BindingTarget, BindingView, EntryView } from "../environments/store.js";
import { parseRepoName } from "../github/refs.js";
import { ENV_OWNER_ONLY, refuseInSession } from "../owner-only.js";
import { InvalidRequest } from "../refusal.js";
import { parseTicketRef, type TicketRef, ticketIdentity } from "../refs.js";
import { safeText } from "../text.js";
import { machineOfProcess, type SecretMachine } from "./secret.js";

export interface EnvIo {
  readonly out: (text: string) => void;
  /** Where the secret store is; tests pass their own. */
  readonly machine?: SecretMachine;
}

const BIND_NEEDS_PASSKEY = "Binding an environment gives workers access to its secrets, so it needs your passkey. A page for it comes with klyro-sh/klyro#950.";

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
    .description("Show an environment's secrets with their hosts, never a value, and what it is bound to")
    .action(async (name: string) => {
      refuseInSession(deps.env, ENV_OWNER_ONLY);
      const { entries, bindings } = await store.show(name);
      const stored = await secretStore(deps, io.machine ?? machineOfProcess())
        .list()
        .catch(() => undefined);
      print([
        `${name}:`,
        ...(entries.length === 0 ? ["  no secrets"] : entries.flatMap((entry) => entryLines(entry, stored))),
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
    .description("Remove an environment that nothing is bound to, or one secret from it; the secret's value stays stored")
    .action(async (name: string, secret: string | undefined) => {
      refuseInSession(deps.env, ENV_OWNER_ONLY);
      if (secret === undefined) {
        await store.removeEnvironment(name);
        return print([`Removed the environment ${name}.`]);
      }
      await store.removeSecret(name, secret);
      print([`Removed ${secret} from ${name}.`]);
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

/** `stored` is undefined when the secret store cannot be listed. */
function entryLines(entry: EntryView, stored: readonly string[] | undefined): string[] {
  const value = stored === undefined ? "cannot tell" : stored.includes(entry.secret) ? "stored" : `none stored; \`klyro secret set ${entry.secret}\` stores one`;
  return [
    `  ${entry.secret}  ${standing(entry.why)}`,
    `    hosts: ${entry.hosts.join(", ")}`,
    `    header: ${entry.header}`,
    `    prefix: ${entry.prefix === "" ? "none" : entry.prefix}`,
    `    variable: ${entry.variable}`,
    `    value: ${value}`,
  ];
}
