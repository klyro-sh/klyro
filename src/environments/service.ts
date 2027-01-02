import { createHash } from "node:crypto";
import type { AuthenticationResponseJSON, PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/server";
import type { Clock } from "../clock.js";
import { ENVIRONMENT_NEEDS_PASSKEY, ENVIRONMENT_PASSKEY_UNREADABLE, type EnvironmentChange, ENVIRONMENTS_CHANGED, type PasskeyStore, type Signer } from "../decisions/passkey.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { checkOwnersSecretName, checkSecretValue, type SecretStore } from "../secret-store/store.js";
import { type BindingRow, type ChallengeAnswer, type CommandRow, commandSays, type EntryRow, type EnvironmentsView, saysOf, type SignedChange, type SignedContent, type Standing, type UnsignedChange } from "../web/shared-environments.js";
import { type BindingTarget, normalHosts, normalVariables, targetOf, trackOf } from "./model.js";
import {
  type BindingView,
  checkCommand,
  checkCommandPlace,
  checkEntry,
  checkName,
  checkPlace,
  type CommandView,
  describeTarget,
  EnvironmentsUnreadable,
  type EntryView,
  type EnvironmentsSnapshot,
  type EnvironmentStore,
  noEnvironment,
  notBound,
} from "./store.js";

/**
 * What the localhost page does with the environments (SPEC "Environments"):
 * it reads them, asks the owner's passkey for each change that gives a worker
 * more, makes the changes that need no signature, and stores the value the
 * owner typed for a secret. No stored value is read here.
 */

export type { BindingRow, CommandRow, EntryRow, EnvironmentsView, SignedChange, SignedContent, UnsignedChange } from "../web/shared-environments.js";

type Secret = Extract<SignedChange, { readonly kind: "secret" }>;
type Command = Extract<SignedChange, { readonly kind: "command" }>;
type Bind = Extract<SignedChange, { readonly kind: "bind" }>;
type UnbindTrack = Extract<SignedChange, { readonly kind: "unbind" }>;

export type EnvironmentChallenge = ChallengeAnswer & { readonly options: PublicKeyCredentialRequestOptionsJSON };

/** The page's own signer; a Tailscale page's refuses. */
export type EnvironmentSigner = Pick<Signer, "environmentOptions" | "verifyEnvironment">;

export interface EnvironmentsServiceDeps {
  readonly store: EnvironmentStore;
  readonly secrets: Pick<SecretStore, "list" | "write">;
  readonly passkeys: PasskeyStore;
  readonly clock: Clock;
  /** Klyro's log. */
  readonly log?: ((line: string) => void) | undefined;
}

/** The change was made, but the environments could not be read for the answer. No refusal: one says that nothing was changed. The service has logged why. */
export class ReadAfterChangeError extends Error {
  constructor() {
    super("the change was made, but the environments cannot be read again; look again to see why");
    this.name = "ReadAfterChangeError";
  }
}

/** The store failed while it wrote a value, so nobody can tell whether it is there. The text is fixed, since the store's own may repeat the value; the service has logged the error's code. */
export class ValueUnclearError extends Error {
  constructor() {
    super("Klyro cannot tell whether the value was stored; `klyro secret list` in a terminal shows the names");
    this.name = "ValueUnclearError";
  }
}

/** A value the owner typed for a secret. `replace` says that they saw one stored under the name. */
export interface TypedValue {
  readonly secret: string;
  readonly value: string;
  readonly replace: boolean;
}

/** Whether an error is one of Klyro's own refusals, whose text repeats no value. */
const isRefusal = (error: unknown): boolean => error instanceof Refusal || error instanceof InvalidRequest;

/** Why a read or a write failed. Any other error's text may repeat the file or a value, so only its code or name is kept. */
function reasonOf(error: unknown): string {
  if (error instanceof EnvironmentsUnreadable) return error.reason;
  if (error instanceof Error) return (error as NodeJS.ErrnoException).code ?? error.name;
  return "unknown error";
}

const standing = <T extends { readonly why?: string }>(view: T): T & Standing => (view.why === undefined ? { ...view, counts: true } : view);

/** What the passkey signs, and the store takes, for `content`. */
function changeOf(content: SignedContent): EnvironmentChange {
  const { at } = content;
  if (content.kind === "secret") {
    const { environment, secret, hosts, wildcard, header, prefix, variable } = content;
    return { kind: "environment-secret", content: { environment, secret, hosts, wildcard, header, prefix, variable, at } };
  }
  if (content.kind === "command") {
    const { environment, command, program, args, variables } = content;
    return { kind: "environment-command", content: { environment, command, program, args, variables, at } };
  }
  if (content.kind === "bind") {
    const { target, name, environment } = content;
    return { kind: "environment-binding", content: { kind: target, target: name, environment, at } };
  }
  const { name, environment } = content;
  return { kind: "environment-unbinding", content: { track: name, environment, at } };
}

export class EnvironmentsService {
  constructor(private readonly deps: EnvironmentsServiceDeps) {}

  async view(): Promise<EnvironmentsView> {
    const { version, environments, bindings } = await this.deps.store.snapshot();
    const [passkey, stored] = await Promise.all([this.passkey(), this.stored()]);
    return {
      version,
      passkey,
      environments: environments.map(({ name, entries, commands }) => ({ name, secrets: entries.map(standing<EntryView>), commands: commands.map(standing<CommandView>) })),
      bindings: bindings.map(standing<BindingView>),
      ...(stored !== undefined ? { stored } : {}),
    };
  }

  /** The names the secret store has, or `undefined` when it cannot be listed, which only Klyro's log says. */
  private async stored(): Promise<string[] | undefined> {
    try {
      return await this.deps.secrets.list();
    } catch (error) {
      this.deps.log?.(`The environments are shown without the stored secrets' names, which cannot be listed: ${reasonOf(error)}. Run \`klyro secret list\` in a terminal to see why.`);
      return undefined;
    }
  }

  /** The passkey options for one change, for a page that read the file's `version`. Everything answered comes from one read of the file. */
  async challenge(change: SignedChange, version: string, signer: EnvironmentSigner): Promise<EnvironmentChallenge> {
    const at = new Date(this.deps.clock.now()).toISOString();
    // The rules come first: they need nothing but what was sent.
    const against = askedOf(change, at);
    const now = await this.deps.store.snapshot();
    await this.needPasskey();
    if (now.version !== version) throw new Refusal(ENVIRONMENTS_CHANGED);
    const { content, ...rest } = against(now);
    return { options: await signer.environmentOptions(changeOf(content), now.version), content, ...rest };
  }

  /** Makes a change the owner signed. The signature is checked before anything `content` says. */
  async sign(content: SignedContent, assertion: AuthenticationResponseJSON | undefined, signer: EnvironmentSigner): Promise<EnvironmentsView> {
    const { store } = this.deps;
    const seen = await store.version();
    await this.needPasskey();
    const change = changeOf(content);
    const signature = await signer.verifyEnvironment(change, assertion, seen);
    if (change.kind === "environment-secret") await store.putSecret(change.content, signature, seen);
    else if (change.kind === "environment-command") await store.putCommand(change.content, signature, seen);
    else if (change.kind === "environment-binding") await store.bind(change.content, signature, seen);
    else await store.unbindSigned(change.content, signature, seen);
    return this.viewAfter();
  }

  /** Makes a change that needs no signature; the store refuses one that does. */
  async change(change: UnsignedChange): Promise<EnvironmentsView> {
    const { store } = this.deps;
    if (change.kind === "create") await store.create(change.environment);
    else if (change.kind === "remove-secret") await store.removeSecret(change.environment, change.secret);
    else if (change.kind === "remove-command") await store.removeCommand(change.environment, change.command);
    else if (change.kind === "remove-environment") await store.removeEnvironment(change.environment);
    else if (change.kind === "bind-none") await store.bindNone(trackOf(change.track));
    else await store.unbind(targetOf(change.target, change.name));
    return this.viewAfter();
  }

  /**
   * Stores the value the owner typed. `signed` checks the passkey's signature
   * over the name, the value's SHA-256 in lowercase hex and `replace`, and
   * comes after every other refusal, so that none of them uses up a challenge.
   */
  async storeValue({ secret, value, replace }: TypedValue, signed: (digest: string) => Promise<void>): Promise<EnvironmentsView> {
    checkOwnersSecretName(secret);
    checkSecretValue(value);
    const there = (await this.storedNames()).includes(secret);
    if (there && !replace) throw new Refusal(`a value is stored under ${secret} already`);
    if (!there && replace) throw new Refusal(`no value is stored under ${secret}`);
    await this.needPasskey();
    // Worked out here, from the value that is stored: a signature for one value stores no other.
    await signed(createHash("sha256").update(value).digest("hex"));
    try {
      await this.deps.secrets.write(secret, value);
    } catch (error) {
      if (isRefusal(error)) throw error;
      this.deps.log?.(`Klyro cannot tell whether a secret's value was stored: ${reasonOf(error)}`);
      throw new ValueUnclearError();
    }
    return this.viewAfter();
  }

  /** The names the secret store has, or a refusal without what an error that is not Klyro's says. */
  private async storedNames(): Promise<string[]> {
    try {
      return await this.deps.secrets.list();
    } catch (error) {
      if (isRefusal(error)) throw error;
      this.deps.log?.(`No secret's value was stored, since the secret store cannot be listed: ${reasonOf(error)}`);
      throw new Refusal("the secret store cannot be listed, so nothing was stored");
    }
  }

  /** The view after a write. When it cannot be read, only Klyro's log says why. */
  private async viewAfter(): Promise<EnvironmentsView> {
    try {
      return await this.view();
    } catch (error) {
      this.deps.log?.(`The environments were changed, but they cannot be read again: ${reasonOf(error)}`);
      throw new ReadAfterChangeError();
    }
  }

  private async passkey(): Promise<EnvironmentsView["passkey"]> {
    try {
      return (await this.deps.passkeys.read()) === undefined ? "missing" : "registered";
    } catch {
      return "unreadable";
    }
  }

  private async needPasskey(): Promise<void> {
    const passkey = await this.passkey();
    if (passkey !== "registered") throw new Refusal(passkey === "missing" ? ENVIRONMENT_NEEDS_PASSKEY : ENVIRONMENT_PASSKEY_UNREADABLE);
  }
}

type Now = Omit<EnvironmentChallenge, "options">;
type At = { readonly at: string };

/** Checks `change` against the rules, in the form it is stored in, and gives what checks it against the environments as they stand. */
function askedOf(change: SignedChange, at: string): (now: EnvironmentsSnapshot) => Now {
  switch (change.kind) {
    case "secret": {
      const content = { ...change, hosts: normalHosts(change.hosts), at };
      checkEntry(content);
      return (now) => secretNow(content, now);
    }
    case "command": {
      const content = { ...change, variables: normalVariables(change.variables), at };
      checkCommand(content);
      return (now) => commandNow(content, now);
    }
    case "bind": {
      const content = { ...change, name: targetOf(change.target, change.name).target, at };
      checkName(content.environment, "an environment");
      return (now) => bindNow(content, now);
    }
    case "unbind": {
      const asked = { ...change, name: targetOf(change.target, change.name).target, at };
      return (now) => unbindNow(asked, now);
    }
  }
}

function secretNow(content: Secret & At, now: EnvironmentsSnapshot): Now {
  const entries = now.environments.find(({ name }) => name === content.environment)?.entries;
  checkPlace(content, entries);
  const before = entries?.find(({ secret }) => secret === content.secret);
  if (before === undefined) return { content };
  if (before.why === undefined && saysOf(before) === saysOf(content)) throw new Refusal(`${content.secret} stands in ${content.environment} exactly so already; there is nothing to sign`);
  return { content, before: standing(before) };
}

function commandNow(content: Command & At, now: EnvironmentsSnapshot): Now {
  const commands = now.environments.find(({ name }) => name === content.environment)?.commands;
  checkCommandPlace(content, commands?.map(({ command }) => command));
  const before = commands?.find(({ command }) => command === content.command);
  if (before === undefined) return { content };
  if (before.why === undefined && commandSays(before) === commandSays(content)) throw new Refusal(`the command ${content.command} stands in ${content.environment} exactly so already; there is nothing to sign`);
  return { content, before: standing(before) };
}

const bindingNow = (now: EnvironmentsSnapshot, { kind, target }: BindingTarget): BindingView | undefined => now.bindings.find((binding) => binding.kind === kind && binding.target === target);

function bindNow(content: Bind & At, now: EnvironmentsSnapshot): Now {
  if (!now.environments.some(({ name }) => name === content.environment)) throw noEnvironment(content.environment);
  const target: BindingTarget = { kind: content.target, target: content.name };
  const before = bindingNow(now, target);
  if (before === undefined) return { content };
  if (before.why === undefined && before.environment === content.environment) throw new Refusal(`${describeTarget(target)} is bound to ${content.environment} already; there is nothing to sign`);
  return { content, before: standing(before) };
}

function unbindNow(asked: UnbindTrack & At, now: EnvironmentsSnapshot): Now {
  const target: BindingTarget = { kind: "track", target: asked.name };
  const before = bindingNow(now, target);
  if (before === undefined) throw notBound(target);
  const repos = now.bindings.flatMap(({ kind, target: repo, environment }) => (kind === "repo" && environment !== null ? [{ repo, environment }] : []));
  if (repos.length === 0) throw new Refusal(`no repo has an environment, so removing the binding of ${describeTarget(target)} needs no signature`);
  return { content: { ...asked, environment: before.environment }, before: standing(before), repos };
}
