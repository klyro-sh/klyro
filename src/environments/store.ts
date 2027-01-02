import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { Clock } from "../clock.js";
import {
  checkSignedEnvironmentBinding,
  checkSignedEnvironmentCommand,
  checkSignedEnvironmentSecret,
  checkSignedEnvironmentUnbinding,
  type EnvironmentBindingContent,
  type EnvironmentCommandContent,
  ENVIRONMENTS_CHANGED,
  type EnvironmentSecretContent,
  type EnvironmentUnbindingContent,
  type OwnerSignature,
  type PasskeyStore,
  type SignatureCheck,
  SignatureError,
} from "../decisions/passkey.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { parseRepoName } from "../github/refs.js";
import { withLock } from "../lock.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { type TicketRef, ticketIdentity } from "../refs.js";
import { SECRET_NAME } from "../secret-store/store.js";
import { type BindingTarget, commandProblem, entryProblem, type EnvironmentsFile, fileSchema, isRepoKey, isTrackKey, MAX_COMMANDS, MAX_ENVIRONMENTS, MAX_SECRETS } from "./model.js";

/**
 * The owner's environments (SPEC "Environments"), in `environments.json` in
 * Klyro's config folder. An entry, a broker command or a binding counts only while the signature
 * of the Mac's passkey over exactly its content verifies, which is checked at
 * every read. No value of a secret is here.
 */

export const ENVIRONMENTS_FILE = "environments.json";
const MAX_BYTES = 1024 * 1024;

export interface EnvironmentStoreDeps {
  readonly configDir: string;
  /** The Mac's passkey, read from `passkey.json` alone. */
  readonly passkeys: PasskeyStore;
  readonly clock: Clock;
}

/** What an entry says of its secret. */
export type EnvironmentSecret = Pick<EnvironmentSecretContent, "secret" | "hosts" | "wildcard" | "header" | "prefix" | "variable">;

/** What a broker command says. */
export type EnvironmentCommand = Pick<EnvironmentCommandContent, "command" | "program" | "args" | "variables">;

/** What a worker gets. */
export type TicketEnvironment =
  /** `binding` is the track's when it is bound to none on purpose, and absent when neither the track nor the repo has one. */
  | { readonly kind: "none"; readonly binding?: BindingTarget }
  | {
      readonly kind: "environment";
      readonly name: string;
      /** The binding that gives it. */
      readonly binding: BindingTarget;
      /** The entries that count. */
      readonly secrets: readonly EnvironmentSecret[];
      /** The names of the others, each with why it does not count. */
      readonly refused: readonly { readonly secret: string; readonly why: string }[];
      /** The broker commands that count, whether or not the environment has an entry for their secrets. */
      readonly commands: readonly EnvironmentCommand[];
      readonly refusedCommands: readonly { readonly command: string; readonly why: string }[];
    }
  /** `binding` does not count; `environment` is the one it names. */
  | { readonly kind: "refused"; readonly why: string; readonly binding: BindingTarget; readonly environment: string };

/** An entry as it is stored, with the time it was signed at; `why` says why it does not count, and is absent when it does. */
export type EntryView = EnvironmentSecret & { readonly at: string; readonly why?: string };

/** A broker command as it is stored; `at` and `why` as in `EntryView`. */
export type CommandView = EnvironmentCommand & { readonly at: string; readonly why?: string };

/** A binding as it is stored, to no environment on purpose when that is null; `why` as in `EntryView`. */
export type BindingView = BindingTarget & { readonly environment: string | null; readonly why?: string };

/** Everything one read of the file gives. */
export interface EnvironmentsSnapshot {
  /** The SHA-256 of the file's bytes, or of nothing when there is no file. */
  readonly version: string;
  readonly environments: readonly { readonly name: string; readonly entries: readonly EntryView[]; readonly commands: readonly CommandView[] }[];
  readonly bindings: readonly BindingView[];
}

const versionOf = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const EMPTY: EnvironmentsFile = { version: 1, environments: {}, tracks: {}, repos: {} };

/** The record's own value under `key`: `constructor` is a name like any other. */
function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function without<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
}

/** A binding as the file holds it, its signature not checked yet. */
type StoredBinding = BindingTarget & { readonly environment: string | null; readonly at?: string; readonly signature?: unknown };

export const describeTarget = ({ kind, target }: BindingTarget): string => `${kind} ${target}`;

export const noEnvironment = (name: string): Refusal => new Refusal(`no environment is named ${name}; \`klyro env list\` prints the names`);

export const notBound = (binding: BindingTarget): Refusal => new Refusal(`${describeTarget(binding)} is not bound to an environment; nothing was changed`);

/** Refuses a name that breaks the pattern, without repeating it: the owner may have typed a value in its place. */
export function checkName(name: string, whose: "an environment" | "a secret" | "a command"): void {
  if (!SECRET_NAME.test(name)) {
    throw new InvalidRequest(`${whose}'s name is 1 to 63 lowercase letters, digits and hyphens, and starts with a letter; the name given is not, and is not repeated here`);
  }
}

/** Refuses an entry that breaks a rule of the model, repeating nothing of it. */
export function checkEntry(entry: EnvironmentSecretContent): void {
  checkName(entry.environment, "an environment");
  checkName(entry.secret, "a secret");
  const problem = entryProblem(entry);
  if (problem !== undefined) throw new InvalidRequest(`${problem}; nothing was changed`);
}

/** Refuses an entry that its environment has no place for. `there` is what the environment holds, undefined when it does not exist. */
export function checkPlace({ environment, secret, variable }: EnvironmentSecretContent, there: readonly Pick<EnvironmentSecret, "secret" | "variable">[] | undefined): void {
  if (there === undefined) throw noEnvironment(environment);
  const others = there.filter((entry) => entry.secret !== secret);
  const taken = others.find((entry) => entry.variable === variable);
  if (taken !== undefined) throw new Refusal(`the secret ${taken.secret} of ${environment} has the variable ${variable} already; nothing was changed`);
  if (others.length >= MAX_SECRETS) throw new Refusal(`${environment} has ${MAX_SECRETS} secrets, the most an environment holds; remove one first`);
}

/** Refuses a broker command that breaks a rule of the model, repeating nothing of it. */
export function checkCommand(command: EnvironmentCommandContent): void {
  checkName(command.environment, "an environment");
  checkName(command.command, "a command");
  const problem = commandProblem(command);
  if (problem !== undefined) throw new InvalidRequest(`${problem}; nothing was changed`);
}

/** Refuses a broker command that its environment has no place for. `there` is the names it holds, undefined when it does not exist. */
export function checkCommandPlace({ environment, command }: EnvironmentCommandContent, there: readonly string[] | undefined): void {
  if (there === undefined) throw noEnvironment(environment);
  if (there.filter((name) => name !== command).length >= MAX_COMMANDS) throw new Refusal(`${environment} has ${MAX_COMMANDS} commands, the most an environment holds; remove one first`);
}

function checkTarget({ kind, target }: BindingTarget): void {
  if (!(kind === "track" ? isTrackKey : isRepoKey)(target)) throw new InvalidRequest(`that is not a ${kind} as Klyro writes one; nothing was changed`);
}

/** Why a check says that something does not count; undefined when it does. */
function whyNot(check: SignatureCheck): string | undefined {
  if (check.state === "signed") return undefined;
  return check.state === "unsigned" ? "it is not signed" : check.why;
}

/** The environments file cannot be read. `reason` says why, and repeats nothing the file holds. */
export class EnvironmentsUnreadable extends Refusal {
  constructor(readonly reason: string) {
    super(`${reason}; nothing was changed`);
  }
}

export class EnvironmentStore {
  readonly file: string;

  constructor(private readonly deps: EnvironmentStoreDeps) {
    this.file = join(deps.configDir, ENVIRONMENTS_FILE);
  }

  /**
   * What a worker on `track`, with a ticket in `repo` (`owner/repo`), gets. A
   * track's binding that does not count never falls back to the repo's. Reads
   * the file and the passkey fresh each time, and writes nothing.
   */
  async forTicket(track: TicketRef, repo: string): Promise<TicketEnvironment> {
    const { file } = await this.read();
    const binding = this.bindingOf(file, { kind: "track", target: ticketIdentity(track) }) ?? this.bindingOf(file, { kind: "repo", target: parseRepoName(repo) });
    if (binding === undefined) return { kind: "none" };
    const { environment, kind, target } = binding;
    if (environment === null) return { kind: "none", binding: { kind, target } };
    const why = await this.bindingProblem(file, binding);
    if (why !== undefined) return { kind: "refused", why: `the binding of ${describeTarget(binding)} does not count: ${why}`, binding: { kind, target }, environment };
    const [entries, commands] = await Promise.all([this.entriesOf(file, environment), this.commandsOf(file, environment)]);
    return {
      kind: "environment",
      name: environment,
      binding: { kind, target },
      secrets: entries.filter((entry) => entry.why === undefined).map(({ at: _at, ...entry }) => entry),
      refused: entries.flatMap(({ secret, why: problem }) => (problem === undefined ? [] : [{ secret, why: problem }])),
      commands: commands.filter((command) => command.why === undefined).map(({ at: _at, ...command }) => command),
      refusedCommands: commands.flatMap(({ command, why: problem }) => (problem === undefined ? [] : [{ command, why: problem }])),
    };
  }

  /** Every environment with its number of secrets, and every binding. */
  async list(): Promise<{ readonly environments: readonly { readonly name: string; readonly secrets: number }[]; readonly bindings: readonly BindingView[] }> {
    const { file } = await this.read();
    const environments = Object.entries(file.environments).map(([name, { secrets }]) => ({ name, secrets: Object.keys(secrets).length }));
    return { environments, bindings: await this.bindingViews(file) };
  }

  /** One environment's entries and broker commands, and what is bound to it. */
  async show(name: string): Promise<{ readonly entries: readonly EntryView[]; readonly commands: readonly CommandView[]; readonly bindings: readonly BindingView[] }> {
    checkName(name, "an environment");
    const { file } = await this.read();
    if (own(file.environments, name) === undefined) throw noEnvironment(name);
    return { entries: await this.entriesOf(file, name), commands: await this.commandsOf(file, name), bindings: (await this.bindingViews(file)).filter((binding) => binding.environment === name) };
  }

  /** Everything in the file, with its version, from one read. */
  async snapshot(): Promise<EnvironmentsSnapshot> {
    const { file, version } = await this.read();
    const environments = await Promise.all(Object.keys(file.environments).map(async (name) => ({ name, entries: await this.entriesOf(file, name), commands: await this.commandsOf(file, name) })));
    return { version, environments, bindings: await this.bindingViews(file) };
  }

  /** The file's version alone. Throws for a file Klyro refuses. */
  async version(): Promise<string> {
    return (await this.read()).version;
  }

  /** Makes an empty environment. */
  async create(name: string): Promise<void> {
    checkName(name, "an environment");
    await this.change((file) => {
      if (own(file.environments, name) !== undefined) throw new Refusal(`there is an environment named ${name} already; nothing was changed`);
      if (Object.keys(file.environments).length >= MAX_ENVIRONMENTS) throw new Refusal(`there are ${MAX_ENVIRONMENTS} environments, the most Klyro keeps; remove one first`);
      return { ...file, environments: { ...file.environments, [name]: { secrets: {} } } };
    });
  }

  /**
   * Stores a secret's entry in an environment, in the place of the one that was
   * there, once it keeps the rules and the signature verifies over exactly it.
   * `seen` is the file's version the owner signed for: any other by now is
   * refused. That the signature's challenge is Klyro's own, used once and in
   * time, and the passkey's counter, `Signer.verifyEnvironment` checks before
   * this is called; without that an older signed entry could be stored again.
   */
  async putSecret(entry: EnvironmentSecretContent, signature: OwnerSignature, seen: string): Promise<void> {
    const { environment, secret, hosts, wildcard, header, prefix, variable, at } = entry;
    checkEntry(entry);
    await this.change(async (file) => {
      const there = own(file.environments, environment);
      const secrets = there?.secrets;
      checkPlace(entry, secrets && Object.entries(secrets).map(([name, stored]) => ({ secret: name, variable: stored.variable })));
      this.mustVerify(await checkSignedEnvironmentSecret({ ...entry, signature }, this.deps.passkeys));
      const stored = { hosts: [...hosts], wildcard, header, prefix, variable, at, signature };
      return { ...file, environments: { ...file.environments, [environment]: { ...there, secrets: { ...secrets, [secret]: stored } } } };
    }, seen);
  }

  /**
   * Stores a broker command in an environment, in the place of the one that
   * was there, once it keeps the rules and the signature verifies over exactly
   * it. `seen`, and what `Signer.verifyEnvironment` checks before, are as for
   * `putSecret`. Whether its secrets have a value is not checked.
   */
  async putCommand(entry: EnvironmentCommandContent, signature: OwnerSignature, seen: string): Promise<void> {
    const { environment, command, program, args, variables, at } = entry;
    checkCommand(entry);
    await this.change(async (file) => {
      const there = own(file.environments, environment);
      if (there === undefined) throw noEnvironment(environment);
      checkCommandPlace(entry, Object.keys(there.commands ?? {}));
      this.mustVerify(await checkSignedEnvironmentCommand({ ...entry, signature }, this.deps.passkeys));
      const stored = { program, args: [...args], variables: [...variables], at, signature };
      return { ...file, environments: { ...file.environments, [environment]: { ...there, commands: { ...there.commands, [command]: stored } } } };
    }, seen);
  }

  /**
   * Binds an environment to a track or a repo, in the place of its last
   * binding, once the signature verifies over exactly that. `seen`, and what
   * `Signer.verifyEnvironment` checks before, are as for `putSecret`.
   */
  async bind(binding: EnvironmentBindingContent, signature: OwnerSignature, seen: string): Promise<void> {
    const { kind, target, environment, at } = binding;
    checkTarget(binding);
    checkName(environment, "an environment");
    await this.change(async (file) => {
      if (own(file.environments, environment) === undefined) throw noEnvironment(environment);
      this.mustVerify(await checkSignedEnvironmentBinding({ ...binding, signature }, this.deps.passkeys));
      const stored = { environment, at, signature };
      return kind === "track" ? { ...file, tracks: { ...file.tracks, [target]: stored } } : { ...file, repos: { ...file.repos, [target]: stored } };
    }, seen);
  }

  /**
   * Removes a track's binding also while a repo has an environment, once the
   * signature verifies over exactly the binding that stands. The signature is
   * not stored: nothing is left that it could stand by. `seen`, and what
   * `Signer.verifyEnvironment` checks before, are as for `putSecret`.
   */
  async unbindSigned(unbinding: EnvironmentUnbindingContent, signature: OwnerSignature, seen: string): Promise<void> {
    const binding: BindingTarget = { kind: "track", target: unbinding.track };
    checkTarget(binding);
    await this.change(async (file) => {
      const stands = this.bindingOf(file, binding);
      if (stands === undefined) throw notBound(binding);
      if (stands.environment !== unbinding.environment) throw new Refusal(`${describeTarget(binding)} is bound to something else than what was signed; nothing was changed`);
      this.mustVerify(await checkSignedEnvironmentUnbinding({ ...unbinding, signature }, this.deps.passkeys));
      return { ...file, tracks: without(file.tracks, binding.target) };
    }, seen);
  }

  /** Binds a track to no environment on purpose, whether or not Klyro has the track. It only narrows, so it needs no signature. */
  async bindNone(track: TicketRef): Promise<void> {
    await this.change((file) => ({ ...file, tracks: { ...file.tracks, [ticketIdentity(track)]: { environment: null } } }));
  }

  /** Removes a binding. A track's stays while any repo has an environment, since the track's workers could then get that one. */
  async unbind(binding: BindingTarget): Promise<void> {
    checkTarget(binding);
    const { kind, target } = binding;
    await this.change((file) => {
      if (this.bindingOf(file, binding) === undefined) throw notBound(binding);
      if (kind === "repo") return { ...file, repos: without(file.repos, target) };
      if (Object.keys(file.repos).length > 0) {
        throw new Refusal(
          `a repo has an environment, which workers on ${describeTarget(binding)} could then get, so this needs your passkey: remove it under Environments on the localhost page. To give the track none instead, run \`klyro env bind ${target} --none\``,
        );
      }
      return { ...file, tracks: without(file.tracks, target) };
    });
  }

  /** Removes a secret's entry. Gives the names of the environment's broker commands that use the secret: they keep it, since they are signed apart. */
  async removeSecret(environment: string, secret: string): Promise<readonly string[]> {
    checkName(environment, "an environment");
    checkName(secret, "a secret");
    let using: string[] = [];
    await this.change((file) => {
      const there = own(file.environments, environment);
      if (there === undefined) throw noEnvironment(environment);
      if (own(there.secrets, secret) === undefined) throw new Refusal(`${environment} has no secret named ${secret}; nothing was changed`);
      using = Object.entries(there.commands ?? {}).flatMap(([name, { variables }]) => (variables.some((used) => used.secret === secret) ? [name] : []));
      return { ...file, environments: { ...file.environments, [environment]: { ...there, secrets: without(there.secrets, secret) } } };
    });
    return using;
  }

  /** Removes a broker command. It only takes access away, so it needs no signature. */
  async removeCommand(environment: string, command: string): Promise<void> {
    checkName(environment, "an environment");
    checkName(command, "a command");
    await this.change((file) => {
      const there = own(file.environments, environment);
      if (there === undefined) throw noEnvironment(environment);
      const { commands = {}, ...rest } = there;
      if (own(commands, command) === undefined) throw new Refusal(`${environment} has no command named ${command}; nothing was changed`);
      const left = without(commands, command);
      return { ...file, environments: { ...file.environments, [environment]: { ...rest, ...(Object.keys(left).length > 0 ? { commands: left } : {}) } } };
    });
  }

  /** Removes an environment with its entries, once nothing is bound to it. */
  async removeEnvironment(name: string): Promise<void> {
    checkName(name, "an environment");
    await this.change((file) => {
      if (own(file.environments, name) === undefined) throw noEnvironment(name);
      const bound = this.bindings(file).filter((binding) => binding.environment === name);
      if (bound.length > 0) throw new Refusal(`${name} is bound to ${bound.map(describeTarget).join(", ")}; unbind it there first`);
      return { ...file, environments: without(file.environments, name) };
    });
  }

  private mustVerify(check: SignatureCheck): void {
    const why = whyNot(check);
    if (why !== undefined) throw new SignatureError(`${why}; nothing was changed`);
  }

  private bindings(file: EnvironmentsFile): StoredBinding[] {
    return [
      ...Object.entries(file.tracks).map(([target, stored]) => ({ kind: "track" as const, target, ...stored })),
      ...Object.entries(file.repos).map(([target, stored]) => ({ kind: "repo" as const, target, ...stored })),
    ];
  }

  private bindingOf(file: EnvironmentsFile, { kind, target }: BindingTarget): StoredBinding | undefined {
    return this.bindings(file).find((binding) => binding.kind === kind && binding.target === target);
  }

  /** Why a binding does not count; undefined when it does, also for none on purpose. */
  private async bindingProblem(file: EnvironmentsFile, { kind, target, environment, at = "", signature }: StoredBinding): Promise<string | undefined> {
    if (environment === null) return undefined;
    const why = whyNot(await checkSignedEnvironmentBinding({ kind, target, environment, at, signature }, this.deps.passkeys));
    if (why !== undefined) return why;
    return own(file.environments, environment) === undefined ? `no environment is named ${environment}` : undefined;
  }

  private async bindingViews(file: EnvironmentsFile): Promise<BindingView[]> {
    return Promise.all(
      this.bindings(file).map(async (binding) => {
        const why = await this.bindingProblem(file, binding);
        const { kind, target, environment } = binding;
        return { kind, target, environment, ...(why !== undefined ? { why } : {}) };
      }),
    );
  }

  /** The entries of an environment, each with why it does not count. One that does not verify never affects another. */
  private async entriesOf(file: EnvironmentsFile, environment: string): Promise<EntryView[]> {
    const checked = await Promise.all(
      Object.entries(own(file.environments, environment)?.secrets ?? {}).map(async ([secret, { at, signature, ...said }]) => ({
        secret,
        ...said,
        at,
        why: entryProblem(said) ?? whyNot(await checkSignedEnvironmentSecret({ environment, secret, ...said, at, signature }, this.deps.passkeys)),
      })),
    );
    const counting = checked.filter((entry) => entry.why === undefined);
    return checked.map(({ why, ...entry }) => {
      const twin = why === undefined ? counting.find((other) => other.secret !== entry.secret && other.variable === entry.variable) : undefined;
      const problem = twin === undefined ? why : `the secret ${twin.secret} has the same variable`;
      return { ...entry, ...(problem !== undefined ? { why: problem } : {}) };
    });
  }

  /** The broker commands of an environment, each with why it does not count. One that does not count affects no other and no secret. */
  private async commandsOf(file: EnvironmentsFile, environment: string): Promise<CommandView[]> {
    return Promise.all(
      Object.entries(own(file.environments, environment)?.commands ?? {}).map(async ([command, { at, signature, ...said }]) => {
        const why = commandProblem(said) ?? whyNot(await checkSignedEnvironmentCommand({ environment, command, ...said, at, signature }, this.deps.passkeys));
        return { command, ...said, at, ...(why !== undefined ? { why } : {}) };
      }),
    );
  }

  /** The file, or an empty one when there is none, and its version. */
  private async read(): Promise<{ readonly file: EnvironmentsFile; readonly version: string }> {
    let bytes: Buffer | undefined;
    try {
      const handle = await open(this.file, "r");
      try {
        if ((await handle.stat()).size <= MAX_BYTES) bytes = await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (isNotFound(error)) return { file: EMPTY, version: versionOf("") };
      // The code alone, such as EACCES.
      throw new EnvironmentsUnreadable(`${this.file} cannot be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
    }
    if (bytes === undefined) throw new EnvironmentsUnreadable(`${this.file} is over 1 MiB, so Klyro does not read it`);
    const file = parseFile(bytes.toString("utf8"));
    if (file === undefined) throw new EnvironmentsUnreadable(`${this.file} is not a file Klyro wrote, or it was changed since: put back a copy of it, or move it away to start over`);
    return { file, version: versionOf(bytes) };
  }

  /** Writes what `next` makes of the file, under the lock, and with `seen` only while the file has that version. An error of `next` leaves the file as it was. */
  private async change(next: (file: EnvironmentsFile) => EnvironmentsFile | Promise<EnvironmentsFile>, seen?: string): Promise<void> {
    await withLock(`${this.file}.lock`, { clock: this.deps.clock }, async () => {
      const { file, version } = await this.read();
      if (seen !== undefined && version !== seen) throw new SignatureError(`${ENVIRONMENTS_CHANGED}; nothing was changed`);
      const text = `${JSON.stringify(await next(file), null, 2)}\n`;
      if (Buffer.byteLength(text) > MAX_BYTES) throw new Refusal(`${this.file} would be over 1 MiB, the most Klyro reads; nothing was changed`);
      if (parseFile(text) === undefined) throw new Refusal("Klyro would not read that back; nothing was changed");
      await writeFileAtomic(this.file, text);
    });
  }
}

/** The file's text as the schema reads it, or undefined. The parsers' errors are dropped: they can quote the text. */
function parseFile(text: string): EnvironmentsFile | undefined {
  try {
    const json: unknown = JSON.parse(text, (key, value: unknown) => {
      // The schema would drop such a key without a word.
      if (key === "__proto__") throw new Error("not a key Klyro writes");
      return value;
    });
    return fileSchema.safeParse(json).data;
  } catch {
    return undefined;
  }
}
