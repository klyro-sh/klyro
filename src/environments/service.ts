import type { AuthenticationResponseJSON, PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/server";
import type { Clock } from "../clock.js";
import { ENVIRONMENT_NEEDS_PASSKEY, ENVIRONMENT_PASSKEY_UNREADABLE, type EnvironmentChange, ENVIRONMENTS_CHANGED, type PasskeyStore, type Signer } from "../decisions/passkey.js";
import { parseRepoName } from "../github/refs.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { parseTicketRef, type TicketRef, ticketIdentity } from "../refs.js";
import type { SecretStore } from "../secret-store/store.js";
import { isRepoKey, isTrackKey, normalHosts } from "./model.js";
import {
  type BindingTarget,
  type BindingView,
  checkEntry,
  checkName,
  checkPlace,
  describeTarget,
  EnvironmentsUnreadable,
  type EntryView,
  type EnvironmentSecret,
  type EnvironmentsSnapshot,
  type EnvironmentStore,
  noEnvironment,
  notBound,
} from "./store.js";

/**
 * What the localhost page does with the environments (SPEC "Environments"):
 * it reads them, asks the owner's passkey for each change that gives a worker
 * more, and makes the changes that need no signature. No value of a secret is
 * read here.
 */

/** Whether something stands: one of the two is there. */
export interface Standing {
  readonly counts?: true;
  /** Why it does not count. */
  readonly why?: string;
}
export type EntryRow = EnvironmentSecret & { readonly at: string } & Standing;
/** `environment` is null for none on purpose. */
export type BindingRow = BindingTarget & { readonly environment: string | null } & Standing;

export interface EnvironmentsView {
  /** The version of the environments file, which a challenge must name. */
  readonly version: string;
  /** The Mac's passkey. */
  readonly passkey: "registered" | "missing" | "unreadable";
  readonly environments: readonly { readonly name: string; readonly secrets: readonly EntryRow[] }[];
  readonly bindings: readonly BindingRow[];
  /** The names the secret store has; absent when it cannot be listed. */
  readonly stored?: readonly string[];
}

type Secret = { readonly kind: "secret"; readonly environment: string } & EnvironmentSecret;
type Bind = { readonly kind: "bind"; readonly target: BindingTarget["kind"]; readonly name: string; readonly environment: string };
type UnbindTrack = { readonly kind: "unbind"; readonly target: "track"; readonly name: string };

/** A change the owner signs, as the page sends it. */
export type SignedChange = Secret | Bind | UnbindTrack;

/** Exactly what the owner signs, in the form it is stored in. */
export type SignedContent = (Secret | Bind | (UnbindTrack & { readonly environment: string | null })) & { readonly at: string };

/** A change that needs no signature: it takes access away, or gives none. */
export type UnsignedChange =
  | { readonly kind: "create"; readonly environment: string }
  | { readonly kind: "remove-secret"; readonly environment: string; readonly secret: string }
  | { readonly kind: "remove-environment"; readonly environment: string }
  | { readonly kind: "bind-none"; readonly track: string }
  | { readonly kind: "unbind"; readonly target: BindingTarget["kind"]; readonly name: string };

export interface EnvironmentChallenge {
  readonly options: PublicKeyCredentialRequestOptionsJSON;
  readonly content: SignedContent;
  /** The entry or the binding that stands now. */
  readonly before?: EntryRow | BindingRow;
  /** For the removal of a track's binding: each bound repo, whose environment the track's workers could then get. */
  readonly repos?: readonly { readonly repo: string; readonly environment: string }[];
}

/** The page's own signer; a Tailscale page's refuses. */
export type EnvironmentSigner = Pick<Signer, "environmentOptions" | "verifyEnvironment">;

export interface EnvironmentsServiceDeps {
  readonly store: EnvironmentStore;
  readonly secrets: Pick<SecretStore, "list">;
  readonly passkeys: PasskeyStore;
  readonly clock: Clock;
  /** Klyro's log. */
  readonly log?: ((line: string) => void) | undefined;
}

/** The change was made, but the environments could not be read for the answer. No refusal: one says that nothing was changed. */
export class ReadAfterChangeError extends Error {
  /** `reason` is for Klyro's log; the answer leaves it out. */
  constructor(readonly reason: string) {
    super("the change was made, but the environments cannot be read again; look again to see why");
    this.name = "ReadAfterChangeError";
  }
}

/** Why a read failed. Any other error's text may repeat the file, so only its code or name is kept. */
function reasonOf(error: unknown): string {
  if (error instanceof EnvironmentsUnreadable) return error.reason;
  if (error instanceof Error) return (error as NodeJS.ErrnoException).code ?? error.name;
  return "unknown error";
}

/** A track as the page sent it. The parser's own error quotes the text, which may be a key pasted in the wrong field. */
function trackOf(text: string): TicketRef {
  try {
    const track = parseTicketRef(text);
    if (isTrackKey(ticketIdentity(track))) return track;
  } catch {
    // Refused below.
  }
  throw new InvalidRequest("a track is its issue, such as owner/repo#123; what was given is not, and is not repeated here; nothing was changed");
}

/** A track or a repo as the page sent it, named as `environments.json` names it. */
export function targetOf(kind: BindingTarget["kind"], text: string): BindingTarget {
  if (kind === "track") return { kind, target: ticketIdentity(trackOf(text)) };
  try {
    const target = parseRepoName(text);
    if (isRepoKey(target)) return { kind, target };
  } catch {
    // Refused below.
  }
  throw new InvalidRequest("a repo is owner/repo; what was given is not, and is not repeated here; nothing was changed");
}

const standing = <T extends { readonly why?: string }>(view: T): T & Standing => (view.why === undefined ? { ...view, counts: true } : view);

/** What the passkey signs, and the store takes, for `content`. */
function changeOf(content: SignedContent): EnvironmentChange {
  const { at } = content;
  if (content.kind === "secret") {
    const { environment, secret, hosts, wildcard, header, prefix, variable } = content;
    return { kind: "environment-secret", content: { environment, secret, hosts, wildcard, header, prefix, variable, at } };
  }
  const { target, name, environment } = content;
  if (content.kind === "bind") return { kind: "environment-binding", content: { kind: target, target: name, environment: content.environment, at } };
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
      environments: environments.map(({ name, entries }) => ({ name, secrets: entries.map(standing<EntryView>) })),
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
    else if (change.kind === "environment-binding") await store.bind(change.content, signature, seen);
    else await store.unbindSigned(change.content, signature, seen);
    return this.viewAfter();
  }

  /** Makes a change that needs no signature; the store refuses one that does. */
  async change(change: UnsignedChange): Promise<EnvironmentsView> {
    const { store } = this.deps;
    if (change.kind === "create") await store.create(change.environment);
    else if (change.kind === "remove-secret") await store.removeSecret(change.environment, change.secret);
    else if (change.kind === "remove-environment") await store.removeEnvironment(change.environment);
    else if (change.kind === "bind-none") await store.bindNone(trackOf(change.track));
    else await store.unbind(targetOf(change.target, change.name));
    return this.viewAfter();
  }

  /** The view after a write. */
  private async viewAfter(): Promise<EnvironmentsView> {
    try {
      return await this.view();
    } catch (error) {
      throw new ReadAfterChangeError(reasonOf(error));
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
  const said = ({ hosts, wildcard, header, prefix, variable }: EnvironmentSecret) => JSON.stringify([hosts, wildcard, header, prefix, variable]);
  if (before.why === undefined && said(before) === said(content)) throw new Refusal(`${content.secret} stands in ${content.environment} exactly so already; there is nothing to sign`);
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
