import { open } from "node:fs/promises";
import { join } from "node:path";
import type { Clock } from "../clock.js";
import {
  checkSignedEnvironmentBinding,
  checkSignedEnvironmentSecret,
  type EnvironmentBindingContent,
  type EnvironmentSecretContent,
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
import { entryProblem, type EnvironmentsFile, fileSchema, isRepoKey, isTrackKey, MAX_ENVIRONMENTS, MAX_SECRETS } from "./model.js";

/**
 * The owner's environments (SPEC "Environments"), in `environments.json` in
 * Klyro's config folder. An entry or a binding counts only while the signature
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

/** What an environment is bound to: a track by its `ticketIdentity`, or a repo as `parseRepoName` gives it. */
export type BindingTarget = Pick<EnvironmentBindingContent, "kind" | "target">;

/** What an entry says of its secret. */
export type EnvironmentSecret = Pick<EnvironmentSecretContent, "secret" | "hosts" | "wildcard" | "header" | "prefix" | "variable">;

/** What a worker gets. */
export type TicketEnvironment =
  | { readonly kind: "none" }
  | {
      readonly kind: "environment";
      readonly name: string;
      /** The entries that count. */
      readonly secrets: readonly EnvironmentSecret[];
      /** The names of the others, each with why it does not count. */
      readonly refused: readonly { readonly secret: string; readonly why: string }[];
    }
  | { readonly kind: "refused"; readonly why: string };

/** An entry as it is stored; `why` says why it does not count, and is absent when it does. */
export type EntryView = EnvironmentSecret & { readonly why?: string };

/** A binding as it is stored, to no environment on purpose when that is null; `why` as in `EntryView`. */
export type BindingView = BindingTarget & { readonly environment: string | null; readonly why?: string };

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

const describe = ({ kind, target }: BindingTarget): string => `${kind} ${target}`;

const noEnvironment = (name: string): Refusal => new Refusal(`no environment is named ${name}; \`klyro env list\` prints the names`);

/** Refuses a name that breaks the pattern, without repeating it: the owner may have typed a value in its place. */
function checkName(name: string, whose: "an environment" | "a secret"): void {
  if (!SECRET_NAME.test(name)) {
    throw new InvalidRequest(`${whose}'s name is 1 to 63 lowercase letters, digits and hyphens, and starts with a letter; the name given is not, and is not repeated here`);
  }
}

function checkTarget({ kind, target }: BindingTarget): void {
  if (!(kind === "track" ? isTrackKey : isRepoKey)(target)) throw new InvalidRequest(`that is not a ${kind} as Klyro writes one; nothing was changed`);
}

/** Why a check says that something does not count; undefined when it does. */
function whyNot(check: SignatureCheck): string | undefined {
  if (check.state === "signed") return undefined;
  return check.state === "unsigned" ? "it is not signed" : check.why;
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
    const file = await this.read();
    const binding = this.bindingOf(file, { kind: "track", target: ticketIdentity(track) }) ?? this.bindingOf(file, { kind: "repo", target: parseRepoName(repo) });
    if (binding === undefined || binding.environment === null) return { kind: "none" };
    const { environment } = binding;
    const why = await this.bindingProblem(file, binding);
    if (why !== undefined) return { kind: "refused", why: `the binding of ${describe(binding)} does not count: ${why}` };
    const entries = await this.entriesOf(file, environment);
    return {
      kind: "environment",
      name: environment,
      secrets: entries.filter((entry) => entry.why === undefined),
      refused: entries.flatMap(({ secret, why: problem }) => (problem === undefined ? [] : [{ secret, why: problem }])),
    };
  }

  /** Every environment with its number of secrets, and every binding. */
  async list(): Promise<{ readonly environments: readonly { readonly name: string; readonly secrets: number }[]; readonly bindings: readonly BindingView[] }> {
    const file = await this.read();
    const environments = Object.entries(file.environments).map(([name, { secrets }]) => ({ name, secrets: Object.keys(secrets).length }));
    return { environments, bindings: await this.bindingViews(file) };
  }

  /** One environment's entries, and what is bound to it. */
  async show(name: string): Promise<{ readonly entries: readonly EntryView[]; readonly bindings: readonly BindingView[] }> {
    checkName(name, "an environment");
    const file = await this.read();
    if (own(file.environments, name) === undefined) throw noEnvironment(name);
    return { entries: await this.entriesOf(file, name), bindings: (await this.bindingViews(file)).filter((binding) => binding.environment === name) };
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
   * It does not check that Klyro issued the signature's challenge, that the
   * challenge is used once and in time, or the passkey's counter: the caller
   * must, or an older signed entry could be stored again (klyro-sh/klyro#951).
   */
  async putSecret(entry: EnvironmentSecretContent, signature: OwnerSignature): Promise<void> {
    const { environment, secret, hosts, wildcard, header, prefix, variable, at } = entry;
    checkName(environment, "an environment");
    checkName(secret, "a secret");
    const problem = entryProblem(entry);
    if (problem !== undefined) throw new InvalidRequest(`${problem}; nothing was changed`);
    await this.change(async (file) => {
      const secrets = own(file.environments, environment)?.secrets;
      if (secrets === undefined) throw noEnvironment(environment);
      const others = without(secrets, secret);
      const taken = Object.keys(others).find((name) => others[name]?.variable === variable);
      if (taken !== undefined) throw new Refusal(`the secret ${taken} of ${environment} has the variable ${variable} already; nothing was changed`);
      if (Object.keys(others).length >= MAX_SECRETS) throw new Refusal(`${environment} has ${MAX_SECRETS} secrets, the most an environment holds; remove one first`);
      this.mustVerify(await checkSignedEnvironmentSecret({ ...entry, signature }, this.deps.passkeys));
      const stored = { hosts: [...hosts], wildcard, header, prefix, variable, at, signature };
      return { ...file, environments: { ...file.environments, [environment]: { secrets: { ...secrets, [secret]: stored } } } };
    });
  }

  /**
   * Binds an environment to a track or a repo, in the place of its last
   * binding, once the signature verifies over exactly that. What `putSecret`
   * leaves to its caller, this does too: that the challenge is Klyro's own, is
   * used once and in time, and the passkey's counter (klyro-sh/klyro#951).
   */
  async bind(binding: EnvironmentBindingContent, signature: OwnerSignature): Promise<void> {
    const { kind, target, environment, at } = binding;
    checkTarget(binding);
    checkName(environment, "an environment");
    await this.change(async (file) => {
      if (own(file.environments, environment) === undefined) throw noEnvironment(environment);
      this.mustVerify(await checkSignedEnvironmentBinding({ ...binding, signature }, this.deps.passkeys));
      const stored = { environment, at, signature };
      return kind === "track" ? { ...file, tracks: { ...file.tracks, [target]: stored } } : { ...file, repos: { ...file.repos, [target]: stored } };
    });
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
      if (this.bindingOf(file, binding) === undefined) throw new Refusal(`${describe(binding)} is not bound to an environment; nothing was changed`);
      if (kind === "repo") return { ...file, repos: without(file.repos, target) };
      if (Object.keys(file.repos).length > 0) {
        throw new Refusal(
          `a repo has an environment, which workers on ${describe(binding)} could then get, so this needs your passkey; the page of klyro-sh/klyro#950 will ask for it. To give the track none, run \`klyro env bind ${target} --none\``,
        );
      }
      return { ...file, tracks: without(file.tracks, target) };
    });
  }

  async removeSecret(environment: string, secret: string): Promise<void> {
    checkName(environment, "an environment");
    checkName(secret, "a secret");
    await this.change((file) => {
      const secrets = own(file.environments, environment)?.secrets;
      if (secrets === undefined) throw noEnvironment(environment);
      if (own(secrets, secret) === undefined) throw new Refusal(`${environment} has no secret named ${secret}; nothing was changed`);
      return { ...file, environments: { ...file.environments, [environment]: { secrets: without(secrets, secret) } } };
    });
  }

  /** Removes an environment with its entries, once nothing is bound to it. */
  async removeEnvironment(name: string): Promise<void> {
    checkName(name, "an environment");
    await this.change((file) => {
      if (own(file.environments, name) === undefined) throw noEnvironment(name);
      const bound = this.bindings(file).filter((binding) => binding.environment === name);
      if (bound.length > 0) throw new Refusal(`${name} is bound to ${bound.map(describe).join(", ")}; unbind it there first`);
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

  /** The file, or an empty one when there is none. */
  private async read(): Promise<EnvironmentsFile> {
    let text: string | undefined;
    try {
      const handle = await open(this.file, "r");
      try {
        if ((await handle.stat()).size <= MAX_BYTES) text = await handle.readFile("utf8");
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (isNotFound(error)) return EMPTY;
      // The code alone, such as EACCES.
      throw new Refusal(`${this.file} cannot be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"}); nothing was changed`);
    }
    if (text === undefined) throw new Refusal(`${this.file} is over 1 MiB, so Klyro does not read it; nothing was changed`);
    const file = parseFile(text);
    if (file === undefined) throw new Refusal(`${this.file} is not a file Klyro wrote, or it was changed since: put back a copy of it, or move it away to start over; nothing was changed`);
    return file;
  }

  /** Writes what `next` makes of the file, under the lock. An error of `next` leaves the file as it was. */
  private async change(next: (file: EnvironmentsFile) => EnvironmentsFile | Promise<EnvironmentsFile>): Promise<void> {
    await withLock(`${this.file}.lock`, { clock: this.deps.clock }, async () => {
      const text = `${JSON.stringify(await next(await this.read()), null, 2)}\n`;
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
