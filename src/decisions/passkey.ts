import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { checkDeviceSignature } from "../crypto/device-signature.js";
import { WEBAUTHN_ALGORITHM_IDS } from "../crypto/inventory.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import type { CounterUse, DeviceKeyStore } from "../identity/device-keys.js";
import type { AdminAction } from "../web/shared-admin.js";
import { appKeyOf, appMaySign, type AppStores, batchAnswer, ClientChallenges, DEVICE_SCHEME, type DeviceAssertion, readDeviceAssertion, readStoredDeviceAssertion, singleAnswer, type StoredDeviceAssertion } from "./device-answers.js";
import { type AnswerSignature, BATCH_MAX, canonicalJson, type Decision, digestOf, isMergeQuestion, isTrustDecision } from "./model.js";
import { MAX_REMOTE_KEYS, readRemoteOwnerKeys, type RemoteKeyStore, type RemoteOwnerKey } from "./remote-keys.js";
import { ownerKeyFile, passkeyFile, REMOTE_KEYS_NAME, remoteKeysFile, remoteOwnerKeysFile } from "../paths.js";

/**
 * Passkey signing for "ask first" answers (SPEC "Decision inbox"). The
 * challenge the owner signs is a random nonce followed by a hash of the
 * decision's digest and the chosen answer, so a signature proves the owner
 * saw that exact question and picked that exact option. On a Mac the
 * prompt is Touch ID.
 *
 * WebAuthn needs a secure context, and an IP address cannot be a relying
 * party, so the local page is always served as http://localhost:<port>.
 * Over Tailscale the page is https://<machine>.ts.net[:port] (tailscale
 * serve), with its own passkeys bound to that name (SPEC "Remote signing").
 *
 * The mobile app signs a decision answer over that same challenge with its own
 * key instead (SPEC "Native app keys"). A caller that checked the app's token
 * names its client; without one only a passkey counts.
 */
export const RP_ID = "localhost";
const CHALLENGE_TTL_MS = 120_000;
/** The most challenges kept at once. */
export const MAX_ISSUED = 32;
const ORIGIN = /^http:\/\/localhost(?::\d{1,5})?$/;
/** A Tailscale MagicDNS origin; its host name is the relying party. */
const REMOTE_ORIGIN = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net)(?::\d{1,5})?$/;

const recordSchema = z.strictObject({
  id: z.string(),
  /** COSE public key, base64url. */
  publicKey: z.string(),
  counter: z.number().int().min(0),
  transports: z.array(z.string()).optional(),
  registeredAt: z.iso.datetime(),
});
export type PasskeyRecord = z.infer<typeof recordSchema>;

export class SignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignatureError";
  }
}

/** The Mac's passkey, which alone may sign this, is missing or cannot be read: the owner has something to do before any signature counts. */
export class PasskeyMissingError extends SignatureError {
  constructor(message: string) {
    super(message);
    this.name = "PasskeyMissingError";
  }
}

// Both paths are spelt once, in paths.ts; re-exported for the key code's callers.
export { ownerKeyFile, passkeyFile };

const ownerKeySchema = z.strictObject({ version: z.literal(1), id: z.string().min(1), publicKey: z.string().min(1) });

/** The owner's passkey as an owner ruling is checked against: its id and public key only. */
export interface OwnerKey {
  readonly id: string;
  /** COSE public key, base64url. */
  readonly publicKey: string;
}

/** The Mac's key owner rulings are checked against, or why there is none: no passkey is registered, or it cannot be read. */
export type RulingKey = { readonly key: OwnerKey } | { readonly none: "missing" | "unreadable" };

async function readOwnerKeyCopy(file: string): Promise<OwnerKey | undefined> {
  try {
    const parsed = ownerKeySchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    return parsed.success ? { id: parsed.data.id, publicKey: parsed.data.publicKey } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Mac's key for checking rulings. `passkey.json` first; where it cannot
 * be read for permission (a session's deny rules, a worker's sandbox), the
 * public copy in `memory/owner-key.json`. No `passkey.json` means no key, even
 * with a copy left behind.
 */
export async function rulingKey(stateDir: string): Promise<RulingKey> {
  let text: string;
  try {
    text = await readFile(passkeyFile(stateDir), "utf8");
  } catch (error) {
    if (isNotFound(error)) return { none: "missing" };
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "EPERM" && code !== "EACCES") return { none: "unreadable" };
    const copy = await readOwnerKeyCopy(ownerKeyFile(stateDir));
    return copy === undefined ? { none: "unreadable" } : { key: copy };
  }
  try {
    const record = recordSchema.parse(JSON.parse(text));
    return { key: { id: record.id, publicKey: record.publicKey } };
  } catch {
    return { none: "unreadable" };
  }
}

/** A key file owner rulings are checked against: `passkey.json` or `remote-keys.json`. */
export type KeyFile = "passkey" | "remote-keys";

/** Every key an owner ruling may be signed with, and the files that could not be read. */
export interface RulingKeys {
  /** The Mac's passkey, which signs on the localhost page. */
  readonly local?: OwnerKey | undefined;
  /** The devices' passkeys, each signing on exactly its own origin. */
  readonly remote: readonly RemoteOwnerKey[];
  readonly unreadable: readonly KeyFile[];
}

/** Reads the keys rulings are checked against, each file by its own (`rulingKey`, `readRemoteOwnerKeys`). Never throws. */
export async function rulingKeys(stateDir: string): Promise<RulingKeys> {
  const [local, remote] = await Promise.all([
    rulingKey(stateDir).catch(() => ({ none: "unreadable" }) as const),
    readRemoteOwnerKeys(remoteKeysFile(stateDir), remoteOwnerKeysFile(stateDir)).catch(() => undefined),
  ]);
  return {
    ...("key" in local ? { local: local.key } : {}),
    remote: remote ?? [],
    unreadable: [...("none" in local && local.none === "unreadable" ? (["passkey"] as const) : []), ...(remote === undefined ? (["remote-keys"] as const) : [])],
  };
}

/** The key with this id, among those that were read; `origin` only on a device's. */
export function rulingKeyOf(keys: RulingKeys, credentialId: string): (OwnerKey & Partial<Pick<RemoteOwnerKey, "origin" | "rpId">>) | undefined {
  return keys.local?.id === credentialId ? keys.local : keys.remote.find((k) => k.id === credentialId);
}

/**
 * The owner's one passkey, in `<state>/passkey.json`. With `copyFile`, it also
 * keeps the public copy owner rulings are checked against (`ownerKeyFile`).
 */
export class PasskeyStore {
  constructor(
    private readonly file: string,
    private readonly copyFile?: string,
  ) {}

  async read(): Promise<PasskeyRecord | undefined> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    return recordSchema.parse(JSON.parse(text));
  }

  async save(record: PasskeyRecord): Promise<void> {
    await writeFileAtomic(this.file, `${JSON.stringify(record, null, 2)}\n`);
    // Every signature saves its counter here: a copy that cannot be written must not fail it. The server's
    // `syncOwnerKey` writes the copy again, and logs it, at its next start or ruling challenge.
    await this.writeCopy(record).catch(() => false);
  }

  /** Removes the passkey and its public copy; returns the record it removed, or undefined when none was readable. */
  async remove(): Promise<PasskeyRecord | undefined> {
    const had = await this.read().catch(() => undefined);
    await rm(this.file, { force: true });
    if (this.copyFile !== undefined) await rm(this.copyFile, { force: true });
    return had;
  }

  /**
   * Brings the public copy in line with `passkey.json`: rewritten when it is
   * missing or differs, deleted when no passkey is registered. Returns a line
   * saying what changed, or undefined when nothing did. A `passkey.json` that
   * cannot be read leaves the copy as it is.
   */
  async syncOwnerKey(): Promise<string | undefined> {
    if (this.copyFile === undefined) return undefined;
    let record: PasskeyRecord | undefined;
    try {
      record = await this.read();
    } catch {
      return undefined;
    }
    if (record === undefined) {
      if ((await readFile(this.copyFile).catch(() => undefined)) === undefined) return undefined;
      await rm(this.copyFile, { force: true });
      return `Removed ${this.copyFile}: no passkey is registered.`;
    }
    return (await this.writeCopy(record)) ? `Rewrote ${this.copyFile} from ${this.file}: it was missing or held another key.` : undefined;
  }

  /** Writes the public copy when it does not hold the record's id and key; true when it wrote. */
  private async writeCopy(record: PasskeyRecord): Promise<boolean> {
    if (this.copyFile === undefined) return false;
    const copy = await readOwnerKeyCopy(this.copyFile);
    if (copy?.id === record.id && copy.publicKey === record.publicKey) return false;
    await writeFileAtomic(this.copyFile, `${JSON.stringify({ version: 1, id: record.id, publicKey: record.publicKey }, null, 2)}\n`);
    return true;
  }
}

/** Why a decision cannot be signed or count as signed: its file no longer matches its digest. */
const CHANGED_AFTER_SIGNING = "the decision changed after signing";

/** Whether the decision's posted content, as its file holds it, still has the digest an answer is bound to. */
export function digestHolds(decision: Pick<Decision, "rawPosted" | "digest">): boolean {
  return digestOf(decision.rawPosted) === decision.digest;
}

/** The bytes the owner signs to answer `decision` with `chosen` and `note`. */
export function answerChallenge(nonce: Uint8Array, decision: Pick<Decision, "digest" | "posted">, chosen: string, note: string): Uint8Array<ArrayBuffer> {
  const bound = createHash("sha256")
    .update(`klyro-answer\0${decision.digest}\0${JSON.stringify({ id: decision.posted.id, chosen, note })}`)
    .digest();
  const out = new Uint8Array(nonce.length + bound.length);
  out.set(nonce, 0);
  out.set(bound, nonce.length);
  return out;
}

/** One decision of a batch answer, as the owner signs it. */
export type BatchEntry = { id: string; digest: string; chosen: string };

/** The list one batch signature covers: each decision's id and digest with the one chosen option, sorted by id. */
export function batchList(decisions: readonly Pick<Decision, "posted" | "digest">[], chosen: string): BatchEntry[] {
  return decisions
    .map((d) => ({ id: d.posted.id, digest: d.digest, chosen }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The bytes the owner signs to answer several trust decisions at once. Its
 * prefix differs from a single answer's, so neither signature passes as the other.
 */
export function batchChallenge(nonce: Uint8Array, list: readonly BatchEntry[]): Uint8Array<ArrayBuffer> {
  const bound = createHash("sha256").update(`klyro-answer-batch\0${canonicalJson(list)}`).digest();
  const out = new Uint8Array(nonce.length + bound.length);
  out.set(nonce, 0);
  out.set(bound, nonce.length);
  return out;
}

/**
 * Refuses a batch the size or shape of which is wrong: empty, too long or
 * naming one decision twice. Run before any decision is loaded.
 */
export function batchShapeProblem(ids: readonly string[]): string | undefined {
  if (ids.length === 0) return "no decisions to answer";
  if (ids.length > BATCH_MAX) return `at most ${BATCH_MAX} decisions in one answer`;
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice !== undefined) return `${twice} is listed twice`;
  return undefined;
}

/** Refuses a batch that holds a decision other than a trust decision. */
export function batchKindProblem(decisions: readonly Pick<Decision, "posted">[]): string | undefined {
  const other = decisions.find((d) => !isTrustDecision(d));
  return other === undefined ? undefined : `${other.posted.id} is not a trust decision; answer it on its own`;
}

/** The bytes the owner signs to set a role's prompt additions to `text` ("" clears them). */
export function promptChallenge(nonce: Uint8Array, role: string, text: string): Uint8Array<ArrayBuffer> {
  const bound = createHash("sha256").update(`klyro-prompt\0${role}\0${text}`).digest();
  const out = new Uint8Array(nonce.length + bound.length);
  out.set(nonce, 0);
  out.set(bound, nonce.length);
  return out;
}

/** What the owner signs to make a fact an owner ruling: the repo (`parseRepoName`), the fact's id and exact text, and the time the server chose. */
export interface RulingContent {
  readonly repo: string;
  readonly id: string;
  readonly text: string;
  readonly at: string;
}

/** What the owner signs to retire an owner ruling. */
export interface RulingRetireContent {
  readonly repo: string;
  readonly id: string;
  readonly reason: string;
  readonly at: string;
}

/** A passkey signature as it is stored with what it signed: in repo memory a ruling or its retirement, in a draft an approval, in `environments.json` an entry, a broker command or a binding. */
export interface OwnerSignature {
  readonly credentialId: string;
  /** The challenge's nonce, base64url. */
  readonly nonce: string;
  readonly assertion: Record<string, unknown>;
}

export type RulingSignature = OwnerSignature;

function boundChallenge(nonce: Uint8Array, prefix: string, content: unknown): Uint8Array<ArrayBuffer> {
  const bound = createHash("sha256").update(`${prefix}\0${canonicalJson(content)}`).digest();
  const out = new Uint8Array(nonce.length + bound.length);
  out.set(nonce, 0);
  out.set(bound, nonce.length);
  return out;
}

/** The bytes the owner signs to make a fact an owner ruling. Its prefix differs from every other challenge's. */
export function rulingChallenge(nonce: Uint8Array, content: RulingContent): Uint8Array<ArrayBuffer> {
  const { repo, id, text, at } = content;
  return boundChallenge(nonce, "klyro-ruling", { repo, id, text, at });
}

/** The bytes the owner signs to retire an owner ruling. Its prefix differs from every other challenge's. */
export function rulingRetireChallenge(nonce: Uint8Array, content: RulingRetireContent): Uint8Array<ArrayBuffer> {
  const { repo, id, reason, at } = content;
  return boundChallenge(nonce, "klyro-ruling-retire", { repo, id, reason, at });
}

/** What the owner signs to approve one revision of a draft (SPEC "Approving a draft"): the draft's id, the revision's number and hash, and the time Klyro chose. */
export interface DraftApprovalContent {
  readonly draft: string;
  readonly revision: number;
  readonly hash: string;
  readonly at: string;
}

/** The bytes the owner signs to approve one revision of a draft. Its prefix differs from every other challenge's. */
export function draftApprovalChallenge(nonce: Uint8Array, content: DraftApprovalContent): Uint8Array<ArrayBuffer> {
  const { draft, revision, hash, at } = content;
  return boundChallenge(nonce, "klyro-draft-approval", { draft, revision, hash, at });
}

/** What the owner signs to put a secret in an environment (SPEC "Environments"): the environment, the secret's name, everything the entry says, and the time Klyro chose. */
export interface EnvironmentSecretContent {
  readonly environment: string;
  readonly secret: string;
  readonly hosts: readonly string[];
  readonly wildcard: boolean;
  readonly header: string;
  readonly prefix: string;
  readonly variable: string;
  readonly at: string;
}

/** The bytes the owner signs to put a secret in an environment. Its prefix differs from every other challenge's. */
export function environmentSecretChallenge(nonce: Uint8Array, content: EnvironmentSecretContent): Uint8Array<ArrayBuffer> {
  const { environment, secret, hosts, wildcard, header, prefix, variable, at } = content;
  return boundChallenge(nonce, "klyro-environment-secret", { environment, secret, hosts, wildcard, header, prefix, variable, at });
}

/** What the owner signs to bind an environment to a track or a repo; `target` is the track's `ticketIdentity` or the repo as `parseRepoName` gives it. */
export interface EnvironmentBindingContent {
  readonly kind: "track" | "repo";
  readonly target: string;
  readonly environment: string;
  readonly at: string;
}

/** The bytes the owner signs to bind an environment. Its prefix differs from every other challenge's. */
export function environmentBindingChallenge(nonce: Uint8Array, content: EnvironmentBindingContent): Uint8Array<ArrayBuffer> {
  const { kind, target, environment, at } = content;
  return boundChallenge(nonce, "klyro-environment-binding", { kind, target, environment, at });
}

/** What the owner signs to remove a track's binding while a repo has an environment: the track's `ticketIdentity`, and what it is bound to now, null for none on purpose. */
export interface EnvironmentUnbindingContent {
  readonly track: string;
  readonly environment: string | null;
  readonly at: string;
}

/** The bytes the owner signs to remove a track's binding. Its prefix differs from every other challenge's. */
export function environmentUnbindingChallenge(nonce: Uint8Array, content: EnvironmentUnbindingContent): Uint8Array<ArrayBuffer> {
  const { track, environment, at } = content;
  return boundChallenge(nonce, "klyro-environment-unbinding", { track, environment, at });
}

/** One argument of a broker command: a fixed text, or a place the worker fills in, with the fixed text right before it. */
export type EnvironmentCommandArgument = string | { readonly prefix: string; readonly kind: string };

/** What the owner signs to put a broker command in an environment (SPEC "Broker commands"): the environment, the command's name, everything the entry says, and the time Klyro chose. */
export interface EnvironmentCommandContent {
  readonly environment: string;
  readonly command: string;
  readonly program: string;
  readonly args: readonly EnvironmentCommandArgument[];
  /** Which secret of the secret store goes into which variable. */
  readonly variables: readonly { readonly variable: string; readonly secret: string }[];
  readonly at: string;
}

/** The bytes the owner signs to put a broker command in an environment. Its prefix differs from every other challenge's. */
export function environmentCommandChallenge(nonce: Uint8Array, content: EnvironmentCommandContent): Uint8Array<ArrayBuffer> {
  const { environment, command, program, args, variables, at } = content;
  return boundChallenge(nonce, "klyro-environment-command", { environment, command, program, args, variables, at });
}

/** A change of the environments that the owner signs (SPEC "What needs the owner's signature"). */
export type EnvironmentChange =
  | { readonly kind: "environment-secret"; readonly content: EnvironmentSecretContent }
  | { readonly kind: "environment-command"; readonly content: EnvironmentCommandContent }
  | { readonly kind: "environment-binding"; readonly content: EnvironmentBindingContent }
  | { readonly kind: "environment-unbinding"; readonly content: EnvironmentUnbindingContent };

function environmentChallenge(change: EnvironmentChange, nonce: Uint8Array): Uint8Array<ArrayBuffer> {
  if (change.kind === "environment-secret") return environmentSecretChallenge(nonce, change.content);
  if (change.kind === "environment-command") return environmentCommandChallenge(nonce, change.content);
  if (change.kind === "environment-binding") return environmentBindingChallenge(nonce, change.content);
  return environmentUnbindingChallenge(nonce, change.content);
}

/** Why a change of the environments cannot be signed on a Tailscale page. */
export const ENVIRONMENT_LOCAL_ONLY = "an environment is changed only on the localhost page, with the Mac's passkey; open that page on Klyro's machine";
/** Why no such change is signed before a passkey exists. */
export const ENVIRONMENT_NEEDS_PASSKEY = "this change of an environment needs your passkey; register one under Passkey in Settings on the localhost page first";
/** Why no such change is signed while `passkey.json` cannot be read. */
export const ENVIRONMENT_PASSKEY_UNREADABLE =
  "the Mac's passkey cannot be read, so no change of an environment is signed; remove it with `klyro passkey remove` in a terminal there, then register a new one under Passkey in Settings on the localhost page";
/** Why a signature no longer counts once the environments file has another version than the one it was asked for. */
export const ENVIRONMENTS_CHANGED = "the environments changed since you looked; look again and sign again";

/** Why a draft cannot be approved on a Tailscale page. */
export const DRAFT_APPROVAL_LOCAL_ONLY = "a draft is approved only on the localhost page, with the Mac's passkey; open that page on Klyro's machine";
/** Why a draft cannot be approved before a passkey exists. */
export const DRAFT_APPROVAL_NEEDS_PASSKEY = "approving a draft needs your passkey; register one under Passkey in Settings on the localhost page first";
/** Why no draft is approved while `passkey.json` cannot be read. */
export const DRAFT_APPROVAL_PASSKEY_UNREADABLE =
  "the Mac's passkey cannot be read, so no draft is approved; remove it with `klyro passkey remove` in a terminal there, then register a new one under Passkey in Settings on the localhost page";

/** Why a ruling cannot be signed on the localhost page before a passkey exists. */
export const RULING_NEEDS_PASSKEY = "an owner ruling needs your passkey; register one under Passkey in Settings first";
/** Why a ruling cannot be signed over Tailscale while the Mac has no passkey: a local process could then undo what the device signed. */
export const RULING_NEEDS_MAC_PASSKEY = "over Tailscale, an owner ruling needs a passkey on the Mac too; register one there first, under Passkey in Settings on the localhost page";
/** Why no ruling is signed while `passkey.json` cannot be read. */
export const RULING_PASSKEY_UNREADABLE =
  "the Mac's passkey cannot be read, so no owner ruling is signed; remove it with `klyro passkey remove` in a terminal there, then register a new one under Passkey in Settings on the localhost page";
/** Why no ruling is signed over Tailscale while `remote-keys.json` cannot be read. */
export const RULING_DEVICES_UNREADABLE =
  `the devices' passkeys cannot be read, so no owner ruling is signed here; delete ${REMOTE_KEYS_NAME} from Klyro's state folder in a terminal on Klyro's machine, then enroll the devices again`;

/** Why a change cannot be signed on a Tailscale page with no passkey of its own, and how to enroll one. */
export function needsEnrolledPasskey(what: string): string {
  return `${what} needs a passkey of this page, and none is registered; get a code from Settings > Access on the Mac, or with \`klyro remote enroll\` in a terminal there, and register one here`;
}

/** What `needsEnrolledPasskey` names for an answer to a merge question. */
export const MERGE_ANSWER = "answering a merge question";

/** An action other than a decision answer that a device signs: a settings change, starting an update, away mode on or off, a ticket's priority, the approval of a ticket's merge, an admin action or, over Tailscale, a role's prompt. */
export type SignedAction =
  | { readonly kind: "settings"; readonly change: Readonly<Record<string, unknown>> }
  | { readonly kind: "update" }
  | { readonly kind: "away"; readonly on: boolean }
  /** A ticket put ahead of the others or not; `issue` as `formatTicketRef` writes it. */
  | { readonly kind: "ticket-priority"; readonly issue: string; readonly on: boolean }
  /** The go-ahead to merge a ticket's PR; `issue` as `formatTicketRef` writes it. */
  | { readonly kind: "approve-merge"; readonly issue: string }
  /** An admin action, such as replacing the passkey or turning remote access off (src/web/shared-admin.ts); a phone signs only some. */
  | { readonly kind: "admin"; readonly action: AdminAction }
  /** A role's prompt additions, as `checkAdditions` returns them, signed over Tailscale; the localhost page has promptOptions. */
  | { readonly kind: "prompt"; readonly role: string; readonly text: string };

/** One JSON text per action, whatever order its keys came in. */
export function canonicalAction(action: SignedAction): string {
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, sort(v)]),
      );
    }
    return value;
  };
  return JSON.stringify(sort(action));
}

/** The bytes a device signs to approve `action` on the page at `origin`. */
export function actionChallenge(nonce: Uint8Array, origin: string, action: SignedAction): Uint8Array<ArrayBuffer> {
  const bound = createHash("sha256").update(`klyro-action\0${origin}\0${canonicalAction(action)}`).digest();
  const out = new Uint8Array(nonce.length + bound.length);
  out.set(nonce, 0);
  out.set(bound, nonce.length);
  return out;
}

/** The bytes a passkey signs to sign in on the page at `origin`. Its prefix differs from every other challenge's, so no other signature passes as a sign-in. */
export function signInChallenge(nonce: Uint8Array, origin: string): Uint8Array<ArrayBuffer> {
  const bound = createHash("sha256").update(`klyro-sign-in\0${origin}`).digest();
  const out = new Uint8Array(nonce.length + bound.length);
  out.set(nonce, 0);
  out.set(bound, nonce.length);
  return out;
}

/** What the owner signs to approve an OAuth client: the client as they saw it, and every scope it will then hold. */
export interface ClientApproval {
  readonly clientId: string;
  readonly name?: string | undefined;
  readonly redirectUris: readonly string[];
  readonly resource: string;
  /** The exact query of the authorization request; its SHA-256 is signed. */
  readonly query: string;
  readonly scopes: readonly string[];
}

/** What is signed: the approval bound to the page at `origin`. */
function approvalContent(origin: string, approval: ClientApproval): object {
  const { clientId, name, redirectUris, resource, query, scopes } = approval;
  return { origin, clientId, name: name ?? null, redirectUris, resource, query: createHash("sha256").update(query).digest("hex"), scopes: [...scopes].sort() };
}

/** The bytes the owner signs to approve an OAuth client on the page at `origin`. Its prefix differs from every other challenge's. */
export function clientApprovalChallenge(nonce: Uint8Array, origin: string, approval: ClientApproval): Uint8Array<ArrayBuffer> {
  return boundChallenge(nonce, "klyro-oauth-client", approvalContent(origin, approval));
}

/** What `ownerOptions` issues a challenge for and `verifyOwner` checks. */
type OwnerKind = "ruling" | "ruling-retire" | "draft-approval" | EnvironmentChange["kind"];

/** Why a signature made for other content of the same kind is refused. */
const ANOTHER: Readonly<Record<OwnerKind, string>> = {
  ruling: "the signature is for another ruling",
  "ruling-retire": "the signature is for another ruling",
  "draft-approval": "the signature is for another draft approval, or the draft was sent back since; read the draft and approve it again",
  "environment-secret": `the signature is for another change, or ${ENVIRONMENTS_CHANGED}`,
  "environment-command": `the signature is for another change, or ${ENVIRONMENTS_CHANGED}`,
  "environment-binding": `the signature is for another change, or ${ENVIRONMENTS_CHANGED}`,
  "environment-unbinding": `the signature is for another change, or ${ENVIRONMENTS_CHANGED}`,
};

type Issued =
  /**
   * `replace`: issued after the current passkey signed its own replacement; the id of that passkey.
   * `codeTaken`: issued after the server took a one-time enrollment code.
   */
  | { readonly kind: "register"; readonly expires: number; readonly replace?: string; readonly codeTaken?: true }
  | { readonly kind: "sign-in"; readonly expires: number }
  | { readonly kind: "prompt"; readonly expires: number; readonly role: string; readonly text: string }
  | {
      readonly kind: "answer";
      readonly expires: number;
      readonly id: string;
      readonly digest: string;
      readonly chosen: string;
      readonly note: string;
      readonly nonce: string;
    }
  | { readonly kind: "action"; readonly expires: number; readonly action: string }
  /** `content`: the canonical JSON of the client's approval. */
  | { readonly kind: "client-approval"; readonly expires: number; readonly content: string }
  /** `content`: the canonical JSON of the signed ruling, retirement, draft approval or change of the environments. */
  | { readonly kind: OwnerKind; readonly expires: number; readonly content: string; readonly nonce: string }
  | { readonly kind: "batch"; readonly expires: number; readonly list: readonly BatchEntry[]; readonly nonce: string };

/** A registration challenge a caller can name: `code` was issued with `codeTaken`, `replacement` with `replace`. A plain one, issued with neither, has no name, so a restricted registration never takes it. */
export type RegistrationChallenge = "code" | "replacement";

/** A public key that signs on one page. */
interface SigningKey {
  readonly id: string;
  readonly publicKey: string;
  readonly counter: number;
  readonly transports?: readonly string[] | undefined;
}

/** Why the localhost page gives no options for a first passkey once one is registered. */
export const PASSKEY_REGISTERED = "a passkey is already registered; replace it in Settings, or remove it with `klyro passkey remove` in a terminal";

export interface SignerDeps {
  readonly clock: Clock;
  /**
   * The page's origin. http://localhost:<port> signs with the owner's one
   * local passkey; https://<machine>.ts.net[:port] signs with the remote
   * passkeys registered on that exact origin.
   */
  readonly origin: string;
  /** The local passkey; needed for the localhost origin. */
  readonly passkeys?: PasskeyStore;
  /** Remote passkeys; needed for a ts.net origin. */
  readonly remoteKeys?: RemoteKeyStore;
  /** The OAuth clients and the app's signing keys; without both, a ts.net page refuses every client. */
  readonly clients?: AppStores["clients"];
  readonly appKeys?: AppStores["appKeys"];
}

/** The signature that comes with a decision answer: a page's passkey assertion, or the app's. */
export type AnswerAssertion = AuthenticationResponseJSON | DeviceAssertion;

/** Why an app that signed correctly is still refused at the counter. */
const COUNTER_REFUSED: Record<Exclude<CounterUse, "saved">, string> = {
  "no-key": "the app's signing key is no longer registered",
  "client-ended": "this client can no longer sign; sign in with the app again",
  used: "the app's counter was used already; sign the answer again",
};

/** The request being answered, and whether a passkey, or for a decision answer the app's key, signed what it asks for. */
const signedRequest = new AsyncLocalStorage<{ signed: boolean }>();

/** Marks the running request as signed. */
function noteSigned(): void {
  const request = signedRequest.getStore();
  if (request !== undefined) request.signed = true;
}

/** Runs `fn`, whose argument says whether a `Signer` has accepted a signature over a change within this very run; one running beside it does not count. */
export function noticeSignature<T>(fn: (signed: () => boolean) => Promise<T>): Promise<T> {
  const request = { signed: false };
  return signedRequest.run(request, () => fn(() => request.signed));
}

/**
 * Issues and checks challenges for one page origin. Challenges live only in
 * this process, expire after two minutes, and are good for one use.
 *
 * The relying party follows from the origin: "localhost" for the local page,
 * the machine's ts.net name for the Tailscale page. A key registered on one
 * never verifies on the other.
 */
export class Signer {
  private readonly issued = new Map<string, Issued>();
  /** The app's challenges, apart from the page's: neither kind reaches or displaces the other. */
  private readonly clientIssued = new ClientChallenges();
  /** Checks run one at a time, so two tabs cannot both save the sign counter. */
  private queue: Promise<unknown> = Promise.resolve();
  readonly rpId: string;
  private readonly local: boolean;

  constructor(private readonly deps: SignerDeps) {
    if (ORIGIN.test(deps.origin)) {
      if (deps.passkeys === undefined) throw new Error("the localhost page signs with the local passkey store");
      this.rpId = RP_ID;
      this.local = true;
    } else {
      const remote = REMOTE_ORIGIN.exec(deps.origin);
      if (remote === null) throw new Error(`a signing page must be http://localhost:<port> or https://<machine>.ts.net[:port], not ${deps.origin}`);
      if (deps.remoteKeys === undefined) throw new Error("the Tailscale page signs with the remote key store");
      this.rpId = remote[1] ?? "";
      this.local = false;
    }
  }

  get origin(): string {
    return this.deps.origin;
  }

  private async keys(): Promise<SigningKey[]> {
    if (this.local) {
      const key = await this.deps.passkeys?.read();
      return key === undefined ? [] : [key];
    }
    return (await this.deps.remoteKeys?.forOrigin(this.deps.origin)) ?? [];
  }

  private async saveCounter(key: SigningKey, counter: number): Promise<void> {
    if (this.local) {
      const record = await this.deps.passkeys?.read();
      if (record !== undefined && record.id === key.id) await this.deps.passkeys?.save({ ...record, counter });
      return;
    }
    await this.deps.remoteKeys?.setCounter(key.id, counter);
  }

  async registered(): Promise<boolean> {
    return (await this.keys()).length > 0;
  }

  /**
   * Options for registering a passkey on this page. The local page takes only
   * the first key (replacing one starts with `klyro passkey remove`); the
   * Tailscale page takes up to MAX_REMOTE_KEYS, each only after the server
   * took a one-time enrollment code.
   */
  async registrationOptions(options: { readonly codeTaken?: boolean } = {}): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const existing = await this.keys();
    if (this.local && existing.length > 0) throw new SignatureError(PASSKEY_REGISTERED);
    if (!this.local && (await this.deps.remoteKeys?.list() ?? []).length >= MAX_REMOTE_KEYS) {
      throw new SignatureError(`at most ${MAX_REMOTE_KEYS} remote passkeys; remove one on Klyro's local Settings page first`);
    }
    return this.newRegistration(existing.map((k) => ({ id: k.id })), undefined, options.codeTaken === true);
  }

  /**
   * Options for registering a new local passkey in place of the current one.
   * The caller first checks that the current passkey signed this replacement;
   * the new one replaces it only through these options.
   */
  async replaceOptions(): Promise<PublicKeyCredentialCreationOptionsJSON> {
    if (!this.local) throw new SignatureError("the passkey is replaced only on the localhost page");
    const [current] = await this.keys();
    if (current === undefined) throw new SignatureError("no passkey is registered; register one instead");
    return this.newRegistration([], current.id, false);
  }

  /** One set of registration rules for a first passkey and a replacement alike. */
  private async newRegistration(exclude: Array<{ id: string }>, replace: string | undefined, codeTaken: boolean): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const options = await generateRegistrationOptions({
      rpName: "Klyro",
      rpID: this.rpId,
      userName: "owner",
      attestationType: "none",
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      ...(exclude.length > 0 ? { excludeCredentials: exclude } : {}),
      // The inventory, not the library's default, decides what Klyro offers (docs/security/crypto-policy.md).
      supportedAlgorithmIDs: [...WEBAUTHN_ALGORITHM_IDS],
    });
    this.remember(options.challenge, {
      kind: "register",
      expires: this.deps.clock.now() + CHALLENGE_TTL_MS,
      ...(replace !== undefined ? { replace } : {}),
      ...(codeTaken ? { codeTaken: true } : {}),
    });
    return options;
  }

  /**
   * Registers a passkey with options this signer issued. Returns its id,
   * whether its options were issued after an enrollment code was taken, and,
   * after a replacement, the id of the local passkey it replaced. With `only`,
   * any challenge it does not name, a plain first registration's included, is
   * refused before the response is verified or anything is saved. The challenge
   * is used up either way.
   */
  async register(
    response: RegistrationResponseJSON,
    { label = "remote passkey", only }: { readonly label?: string; readonly only?: readonly RegistrationChallenge[] } = {},
  ): Promise<{ id: string; codeTaken: boolean; replaced?: string }> {
    const challenge = clientChallenge(response);
    const issued = this.take(challenge, "register");
    const replaces = issued.kind === "register" ? issued.replace : undefined;
    const replacing = replaces !== undefined;
    const codeTaken = issued.kind === "register" && issued.codeTaken === true;
    if (only !== undefined && !(codeTaken && only.includes("code")) && !(replacing && only.includes("replacement"))) {
      throw new SignatureError("the passkey was not registered: this page does not take that kind of registration; start again");
    }
    if (this.local && !replacing && (await this.registered())) throw new SignatureError("a passkey is already registered");
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: this.deps.origin,
        expectedRPID: this.rpId,
        requireUserVerification: true,
        // The server, not only the browser hint, refuses a key outside the inventory.
        supportedAlgorithmIDs: [...WEBAUTHN_ALGORITHM_IDS],
      });
    } catch (error) {
      throw new SignatureError(`the passkey was not registered: ${(error as Error).message}`);
    }
    if (!verification.verified) throw new SignatureError("the passkey was not registered: it did not verify");
    const { credential } = verification.registrationInfo;
    const at = new Date(this.deps.clock.now()).toISOString();
    const transports = credential.transports !== undefined ? { transports: [...credential.transports] } : {};
    const publicKey = Buffer.from(credential.publicKey).toString("base64url");
    let replaced: string | undefined;
    if (this.local) {
      if (replacing) {
        replaced = (await this.deps.passkeys?.read().catch(() => undefined))?.id;
        // Only the passkey that signed for it is replaced: one removed since, or registered since, is not its to give away.
        if (replaced !== replaces) throw new SignatureError("the passkey was not registered: the one it replaces is no longer registered; start again");
      }
      await this.deps.passkeys?.save({ id: credential.id, publicKey, counter: credential.counter, ...transports, registeredAt: at });
    } else {
      // A remote key never takes the local passkey's id: a stored signature names its key by id alone.
      if (credential.id === (await this.deps.passkeys?.read().catch(() => undefined))?.id) throw new SignatureError("the passkey was not registered: it has the local passkey's id");
      try {
        await this.deps.remoteKeys?.add({
          kind: "webauthn",
          id: credential.id,
          publicKey,
          counter: credential.counter,
          ...transports,
          rpId: this.rpId,
          origin: this.deps.origin,
          label: label.slice(0, 80),
          registeredAt: at,
        });
      } catch (error) {
        throw new SignatureError(`the passkey was not registered: ${(error as Error).message}`);
      }
    }
    return { id: credential.id, codeTaken, ...(replaced !== undefined ? { replaced } : {}) };
  }

  /** Options to sign in on this page with its passkey: a fresh nonce bound to this origin, good once for two minutes. */
  async signInOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const keys = await this.keys();
    if (keys.length === 0) throw new SignatureError(this.local ? "no passkey is registered yet; register one on the inbox page" : "no passkey is registered for this page yet");
    const options = await this.requestOptions(keys, signInChallenge(randomBytes(16), this.deps.origin));
    this.remember(options.challenge, { kind: "sign-in", expires: this.deps.clock.now() + CHALLENGE_TTL_MS });
    return options;
  }

  /** Checks a sign-in assertion against a challenge issued for sign-in on this page; returns the key that signed. */
  verifySignIn(assertion: AuthenticationResponseJSON): Promise<{ credentialId: string }> {
    return this.serial(async () => {
      const challenge = clientChallenge(assertion);
      const issued = this.take(challenge, "sign-in");
      if (issued.kind !== "sign-in") throw new SignatureError("that challenge was not issued for sign-in");
      const key = await this.keyFor(assertion);
      const verified = await verifyAssertion(assertion, challenge, this.deps.origin, this.rpId, key, key.counter);
      await this.saveCounter(key, verified.newCounter);
      return { credentialId: key.id };
    });
  }

  /**
   * The stores a client's signature is checked with. `client`, here and below,
   * is the OAuth client whose access token the caller checked, never a value
   * from the request's body.
   */
  private appStores(): AppStores {
    const { clients, appKeys } = this.deps;
    if (this.local || clients === undefined || appKeys === undefined) throw new SignatureError("this page takes no signature of the Klyro app");
    return { clients, appKeys };
  }

  /** Refuses a client that could not sign what it asks a challenge for. */
  private async clientReady(client: string): Promise<void> {
    const { clients, appKeys } = this.appStores();
    if (!(await appMaySign(clients, client, this.deps.origin))) throw new SignatureError("this client cannot sign: it is not the Klyro app, approved on this page");
    if (appKeyOf(await appKeys.list(), client, this.deps.origin) === undefined) {
      throw new SignatureError("this app has no signing key for this page; register it in Settings > Access on Klyro's machine");
    }
  }

  /** This page's passkeys that sign answers. */
  private async answerKeys(merge: boolean): Promise<SigningKey[]> {
    const keys = await this.keys();
    if (keys.length === 0 && !this.local && merge) throw new SignatureError(needsEnrolledPasskey(MERGE_ANSWER));
    if (keys.length === 0) throw new SignatureError(this.local ? "no passkey is registered yet; register one on the inbox page" : "no passkey is registered for this page yet");
    return keys;
  }

  /**
   * Options to sign one answer. The page passes them to the browser's passkey
   * prompt; the app, named by `client`, reads their `challenge`.
   */
  async answerOptions(decision: Decision, chosen: string, note: string, client?: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    if (client !== undefined) await this.clientReady(client);
    const keys = client === undefined ? await this.answerKeys(isMergeQuestion(decision)) : [];
    if (!decision.posted.options.some((o) => o.id === chosen)) throw new SignatureError(`${decision.posted.id} has no option "${chosen}"`);
    if (!digestHolds(decision)) throw new SignatureError(`${decision.posted.id}: ${CHANGED_AFTER_SIGNING}; it cannot be signed`);
    const nonce = randomBytes(16);
    const challenge = answerChallenge(nonce, decision, chosen, note);
    const options = await this.requestOptions(keys, challenge);
    if (client !== undefined) {
      this.rememberFor(client, singleAnswer(decision.posted.id, chosen, note), options.challenge, nonce, decision.digest);
      return options;
    }
    this.remember(options.challenge, {
      kind: "answer",
      expires: this.deps.clock.now() + CHALLENGE_TTL_MS,
      id: decision.posted.id,
      digest: decision.digest,
      chosen,
      note,
      nonce: nonce.toString("base64url"),
    });
    return options;
  }

  /** Options to sign one answer to several trust decisions: the same option for each. `client` as in `answerOptions`. */
  async batchOptions(decisions: readonly Decision[], chosen: string, client?: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const shape = batchShapeProblem(decisions.map((d) => d.posted.id)) ?? batchKindProblem(decisions);
    if (shape !== undefined) throw new SignatureError(shape);
    if (client !== undefined) await this.clientReady(client);
    const keys = client === undefined ? await this.answerKeys(false) : [];
    for (const decision of decisions) {
      if (!decision.posted.options.some((o) => o.id === chosen)) throw new SignatureError(`${decision.posted.id} has no option "${chosen}"`);
      if (!digestHolds(decision)) throw new SignatureError(`${decision.posted.id}: ${CHANGED_AFTER_SIGNING}; it cannot be signed`);
    }
    const list = batchList(decisions, chosen);
    const nonce = randomBytes(16);
    const options = await this.requestOptions(keys, batchChallenge(nonce, list));
    if (client !== undefined) {
      this.rememberFor(client, batchAnswer(list.map((e) => e.id), chosen), options.challenge, nonce, canonicalJson(list));
      return options;
    }
    this.remember(options.challenge, { kind: "batch", expires: this.deps.clock.now() + CHALLENGE_TTL_MS, list, nonce: nonce.toString("base64url") });
    return options;
  }

  /**
   * Checks one signature over several trust decisions against the challenge
   * issued for them and the decisions as they are now. Returns what each
   * decision stores with its answer. With `client`, only that client's own key
   * signs; without one, only a passkey.
   */
  verifyBatch(decisions: readonly Decision[], chosen: string, sent: AnswerAssertion, client?: string): Promise<AnswerSignature> {
    return this.serial(async () => {
      // Refused before the challenge is taken, so a bad request does not use it up.
      const kind = batchKindProblem(decisions);
      if (kind !== undefined) throw new SignatureError(kind);
      const list = batchList(decisions, chosen);
      if (client !== undefined) {
        return { ...(await this.verifyDevice(client, sent, batchAnswer(list.map((e) => e.id), chosen), canonicalJson(list), decisions)), batch: list };
      }
      const assertion = passkeyAssertion(sent);
      const challenge = clientChallenge(assertion);
      const issued = this.take(challenge, "batch");
      if (issued.kind !== "batch") throw new SignatureError("that challenge was not issued for a batch answer");
      if (canonicalJson(list) !== canonicalJson(issued.list)) throw new SignatureError("the signature is for another answer");
      for (const decision of decisions) {
        if (!digestHolds(decision)) throw new SignatureError(`${decision.posted.id}: ${CHANGED_AFTER_SIGNING}; it cannot be signed`);
      }
      const key = await this.keyFor(assertion);
      await this.accept(assertion, challenge, key);
      return { credentialId: key.id, nonce: issued.nonce, assertion: assertion as unknown as Record<string, unknown>, batch: list };
    });
  }

  /** Options to sign one action: exactly this settings change, or one update. */
  async actionOptions(action: SignedAction): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const keys = await this.keys();
    if (keys.length === 0) throw new SignatureError("no passkey is registered for this page yet");
    const options = await this.requestOptions(keys, actionChallenge(randomBytes(16), this.deps.origin, action));
    this.remember(options.challenge, { kind: "action", expires: this.deps.clock.now() + CHALLENGE_TTL_MS, action: canonicalAction(action) });
    return options;
  }

  /**
   * Checks a signed answer against the challenge issued for it and the
   * decision as it is now. Returns what is stored with the answer. `client` as
   * in `verifyBatch`.
   */
  verifyAnswer(decision: Decision, chosen: string, note: string, sent: AnswerAssertion, client?: string): Promise<AnswerSignature> {
    return this.serial(async () =>
      client === undefined
        ? this.verifyAnswerNow(decision, chosen, note, passkeyAssertion(sent))
        : this.verifyDevice(client, sent, singleAnswer(decision.posted.id, chosen, note), decision.digest, [decision]),
    );
  }

  /**
   * Checks the app's signature for `answer`, in the order SPEC gives: the form
   * and the key, which use up no challenge; the challenge; the decisions as
   * they are now; the signature; and only then the counter. A file that cannot
   * be read, a held lock or a failed write goes on as the error it is.
   */
  private async verifyDevice(client: string, sent: unknown, answer: string, covers: string, decisions: readonly Decision[]): Promise<Pick<AnswerSignature, "credentialId" | "nonce" | "assertion">> {
    const { clients, appKeys } = this.appStores();
    const { origin, clock } = this.deps;
    const form = readDeviceAssertion(sent);
    if (form === undefined) throw new SignatureError("the app's signature cannot be read");
    const key = appKeyOf(await appKeys.list(), client, origin);
    if (key === undefined) throw new SignatureError("this app has no signing key for this page");
    if (key.id !== form.keyId) throw new SignatureError("the answer was signed with another key than this app's");
    const issued = this.clientIssued.take(client, answer);
    if (issued === undefined) throw new SignatureError("no challenge was issued to this app for that answer, or it was already used; try again");
    if (issued.expires <= clock.now()) throw new SignatureError("signing took too long; try again");
    if (issued.covers !== covers) throw new SignatureError(`${decisions.map((d) => d.posted.id).join(", ")} changed while you were signing; read it again`);
    for (const decision of decisions) {
      if (!digestHolds(decision)) throw new SignatureError(`${decision.posted.id}: ${CHANGED_AFTER_SIGNING}; it cannot be signed`);
    }
    if (!checkDeviceSignature(key.publicKey, form.signature, { origin, challenge: issued.challenge, counter: form.counter })) throw new SignatureError("the app's signature does not verify");
    const used = await appKeys.useCounter(key, form.counter, () => appMaySign(clients, client, origin));
    if (used !== "saved") throw new SignatureError(COUNTER_REFUSED[used]);
    noteSigned();
    const assertion: StoredDeviceAssertion = { scheme: DEVICE_SCHEME, counter: form.counter, signature: form.signature };
    return { credentialId: key.id, nonce: issued.nonce, assertion };
  }

  /** Checks that `assertion` signs exactly `action`; returns the key that signed it. */
  verifyAction(action: SignedAction, assertion: AuthenticationResponseJSON): Promise<{ credentialId: string }> {
    return this.serial(async () => {
      const challenge = clientChallenge(assertion);
      const issued = this.take(challenge, "action");
      if (issued.kind !== "action" || issued.action !== canonicalAction(action)) throw new SignatureError("the signature is for another change");
      const key = await this.keyFor(assertion);
      await this.accept(assertion, challenge, key);
      return { credentialId: key.id };
    });
  }

  /** Options to approve one OAuth client for one authorization request. */
  async clientApprovalOptions(approval: ClientApproval): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const keys = await this.keys();
    if (keys.length === 0) throw new SignatureError("no passkey is registered for this page yet");
    const options = await this.requestOptions(keys, clientApprovalChallenge(randomBytes(16), this.deps.origin, approval));
    this.remember(options.challenge, { kind: "client-approval", expires: this.deps.clock.now() + CHALLENGE_TTL_MS, content: canonicalJson(approvalContent(this.deps.origin, approval)) });
    return options;
  }

  /** Checks that `assertion` signs exactly this approval; returns the key that signed it. */
  verifyClientApproval(approval: ClientApproval, assertion: AuthenticationResponseJSON): Promise<{ credentialId: string }> {
    return this.serial(async () => {
      const challenge = clientChallenge(assertion);
      const issued = this.take(challenge, "client-approval");
      if (issued.kind !== "client-approval" || issued.content !== canonicalJson(approvalContent(this.deps.origin, approval))) throw new SignatureError("the signature is for another client or request");
      const key = await this.keyFor(assertion);
      await this.accept(assertion, challenge, key);
      return { credentialId: key.id };
    });
  }

  /** Checks an assertion that signs a change, saves its counter, and marks the request it came with as signed (`noticeSignature`). A sign-in signs no change, so it does not come here. */
  private async accept(assertion: AuthenticationResponseJSON, challenge: string, key: SigningKey): Promise<void> {
    const verified = await verifyAssertion(assertion, challenge, this.deps.origin, this.rpId, key, key.counter);
    await this.saveCounter(key, verified.newCounter);
    noteSigned();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async keyFor(assertion: AuthenticationResponseJSON): Promise<SigningKey> {
    const keys = await this.keys();
    if (keys.length === 0) throw new SignatureError("no passkey is registered");
    const key = keys.find((k) => k.id === assertion.id);
    if (key === undefined) throw new SignatureError("this was signed with another passkey than the registered one");
    return key;
  }

  private async requestOptions(keys: readonly SigningKey[], challenge: Uint8Array<ArrayBuffer>): Promise<PublicKeyCredentialRequestOptionsJSON> {
    return generateAuthenticationOptions({
      rpID: this.rpId,
      challenge,
      userVerification: "required",
      allowCredentials: keys.map((k) => ({ id: k.id, ...(k.transports !== undefined ? { transports: k.transports as never } : {}) })),
    });
  }

  private async verifyAnswerNow(decision: Decision, chosen: string, note: string, assertion: AuthenticationResponseJSON): Promise<AnswerSignature> {
    const challenge = clientChallenge(assertion);
    const issued = this.take(challenge, "answer");
    if (issued.kind !== "answer") throw new SignatureError("that challenge was not issued for an answer");
    if (issued.id !== decision.posted.id || issued.chosen !== chosen || issued.note !== note) {
      throw new SignatureError("the signature is for another answer");
    }
    if (issued.digest !== decision.digest) throw new SignatureError(`${decision.posted.id} changed while you were signing; read it again`);
    if (!digestHolds(decision)) throw new SignatureError(`${decision.posted.id}: ${CHANGED_AFTER_SIGNING}; it cannot be signed`);
    const key = await this.keyFor(assertion);
    await this.accept(assertion, challenge, key);
    return { credentialId: key.id, nonce: issued.nonce, assertion: assertion as unknown as Record<string, unknown> };
  }

  /** Options to sign one change of a role's prompt additions (SPEC "Roles"). */
  async promptOptions(role: string, text: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    // The localhost page's own prompt challenge; a remote passkey signs a prompt as an action.
    if (!this.local) throw new SignatureError("a role's prompt is changed only on the localhost page");
    const key = await this.deps.passkeys?.read();
    if (key === undefined) throw new SignatureError("no passkey is registered yet; register one on the inbox page");
    const options = await generateAuthenticationOptions({
      rpID: RP_ID,
      challenge: promptChallenge(randomBytes(16), role, text),
      userVerification: "required",
      allowCredentials: [{ id: key.id, ...(key.transports !== undefined ? { transports: key.transports as never } : {}) }],
    });
    this.remember(options.challenge, { kind: "prompt", expires: this.deps.clock.now() + CHALLENGE_TTL_MS, role, text });
    return options;
  }

  /** Checks a signed prompt change against the challenge issued for that exact role and text. */
  verifyPrompt(role: string, text: string, assertion: AuthenticationResponseJSON): Promise<void> {
    const next = this.queue.then(async () => {
      if (!this.local) throw new SignatureError("a role's prompt is changed only on the localhost page");
      const key = await this.deps.passkeys?.read();
      if (key === undefined) throw new SignatureError("no passkey is registered");
      const challenge = clientChallenge(assertion);
      const issued = this.take(challenge, "prompt");
      if (issued.kind !== "prompt" || issued.role !== role || issued.text !== text) throw new SignatureError("the signature is for another change");
      await this.accept(assertion, challenge, key);
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Throws, saying what to do, unless this page has a passkey that can sign an owner ruling. */
  async rulingReady(): Promise<void> {
    await this.rulingSigners();
  }

  /** Options to sign one owner ruling: exactly this repo, fact id, text and time. */
  rulingOptions(content: RulingContent): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const { repo, id, text, at } = content;
    return this.ownerOptions("ruling", { repo, id, text, at }, (nonce) => rulingChallenge(nonce, content));
  }

  /** Options to sign the retirement of one owner ruling. */
  rulingRetireOptions(content: RulingRetireContent): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const { repo, id, reason, at } = content;
    return this.ownerOptions("ruling-retire", { repo, id, reason, at }, (nonce) => rulingRetireChallenge(nonce, content));
  }

  /** Checks a signed ruling against the challenge issued for exactly this content; returns what the fact stores. */
  verifyRuling(content: RulingContent, assertion: AuthenticationResponseJSON): Promise<RulingSignature> {
    const { repo, id, text, at } = content;
    return this.verifyOwner("ruling", { repo, id, text, at }, (nonce) => rulingChallenge(nonce, content), assertion);
  }

  /** Checks a signed retirement of a ruling against the challenge issued for exactly this content. */
  verifyRulingRetire(content: RulingRetireContent, assertion: AuthenticationResponseJSON): Promise<RulingSignature> {
    const { repo, id, reason, at } = content;
    return this.verifyOwner("ruling-retire", { repo, id, reason, at }, (nonce) => rulingRetireChallenge(nonce, content), assertion);
  }

  /**
   * Options to approve one revision of a draft: exactly this draft, revision,
   * hash and time. Only on the localhost page. `returns` is how often the draft
   * was sent back so far: it is not signed, but `verifyDraftApproval` must be
   * given the same, so a draft sent back meanwhile needs a new signature even
   * when the same revision is in review again.
   */
  draftApprovalOptions(content: DraftApprovalContent, returns: number): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const { draft, revision, hash, at } = content;
    return this.ownerOptions("draft-approval", { draft, revision, hash, at, returns }, (nonce) => draftApprovalChallenge(nonce, content));
  }

  /** Checks a signed approval of a draft against the challenge issued for exactly this content; returns what the draft stores. */
  verifyDraftApproval(content: DraftApprovalContent, assertion: AuthenticationResponseJSON, returns: number): Promise<OwnerSignature> {
    const { draft, revision, hash, at } = content;
    return this.verifyOwner("draft-approval", { draft, revision, hash, at, returns }, (nonce) => draftApprovalChallenge(nonce, content), assertion);
  }

  /**
   * Options to sign one change of the environments: exactly its content. Only
   * on the localhost page. `seen` is the version of the environments file the
   * owner looked at: it is not signed, but `verifyEnvironment` must be given
   * the same, so a signature is worth nothing once anything in the file changed.
   */
  environmentOptions(change: EnvironmentChange, seen: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    return this.ownerOptions(change.kind, { content: change.content, seen }, (nonce) => environmentChallenge(change, nonce));
  }

  /** Checks a signed change of the environments against the challenge issued for exactly this content and `seen`; returns what an entry, a command or a binding stores. */
  verifyEnvironment(change: EnvironmentChange, assertion: AuthenticationResponseJSON | undefined, seen: string): Promise<OwnerSignature> {
    return this.verifyOwner(change.kind, { content: change.content, seen }, (nonce) => environmentChallenge(change, nonce), assertion);
  }

  /** The Mac's key, which alone approves drafts and changes environments. `why` says what each refusal answers. */
  private async macSigners(why: { readonly localOnly: string; readonly unreadable: string; readonly missing: string }): Promise<SigningKey[]> {
    if (!this.local) throw new SignatureError(why.localOnly);
    let keys: SigningKey[];
    try {
      keys = await this.keys();
    } catch {
      throw new PasskeyMissingError(why.unreadable);
    }
    if (keys.length === 0) throw new PasskeyMissingError(why.missing);
    return keys;
  }

  private ownerSigners(kind: OwnerKind): Promise<SigningKey[]> {
    if (kind === "ruling" || kind === "ruling-retire") return this.rulingSigners();
    return this.macSigners(
      kind === "draft-approval"
        ? { localOnly: DRAFT_APPROVAL_LOCAL_ONLY, unreadable: DRAFT_APPROVAL_PASSKEY_UNREADABLE, missing: DRAFT_APPROVAL_NEEDS_PASSKEY }
        : { localOnly: ENVIRONMENT_LOCAL_ONLY, unreadable: ENVIRONMENT_PASSKEY_UNREADABLE, missing: ENVIRONMENT_NEEDS_PASSKEY },
    );
  }

  /** This page's keys, which sign rulings: the Mac's on localhost, over Tailscale those enrolled for exactly this origin. */
  private async rulingSigners(): Promise<SigningKey[]> {
    let keys: SigningKey[];
    try {
      keys = await this.keys();
    } catch {
      throw new SignatureError(this.local ? RULING_PASSKEY_UNREADABLE : RULING_DEVICES_UNREADABLE);
    }
    if (keys.length === 0) throw new SignatureError(this.local ? RULING_NEEDS_PASSKEY : needsEnrolledPasskey("an owner ruling"));
    return keys;
  }

  private async ownerOptions(kind: OwnerKind, content: object, challengeOf: (nonce: Uint8Array) => Uint8Array<ArrayBuffer>): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const keys = await this.ownerSigners(kind);
    const nonce = randomBytes(16);
    const options = await this.requestOptions(keys, challengeOf(nonce));
    this.remember(options.challenge, { kind, expires: this.deps.clock.now() + CHALLENGE_TTL_MS, content: canonicalJson(content), nonce: nonce.toString("base64url") });
    return options;
  }

  private verifyOwner(
    kind: OwnerKind,
    content: object,
    challengeOf: (nonce: Uint8Array) => Uint8Array<ArrayBuffer>,
    assertion: AuthenticationResponseJSON | undefined,
  ): Promise<OwnerSignature> {
    const another = ANOTHER[kind];
    return this.serial(async () => {
      await this.ownerSigners(kind);
      if (assertion === undefined) throw new SignatureError("this needs your passkey's signature");
      const challenge = clientChallenge(assertion);
      const issued = this.take(challenge, kind);
      if (issued.kind !== kind || issued.content !== canonicalJson(content)) throw new SignatureError(another);
      // The challenge is rebuilt from the issued nonce, so a signature over any other nonce is refused too.
      if (Buffer.from(challengeOf(Buffer.from(issued.nonce, "base64url"))).toString("base64url") !== challenge) throw new SignatureError(another);
      const key = await this.keyFor(assertion);
      await this.accept(assertion, challenge, key);
      return { credentialId: key.id, nonce: issued.nonce, assertion: assertion as unknown as Record<string, unknown> };
    });
  }

  /** Keeps a challenge issued to the app's client; it does not count toward MAX_ISSUED. */
  private rememberFor(client: string, answer: string, challenge: string, nonce: Buffer, covers: string): void {
    const now = this.deps.clock.now();
    this.clientIssued.remember(client, answer, { challenge, nonce: nonce.toString("base64url"), expires: now + CHALLENGE_TTL_MS, covers }, now);
  }

  private remember(challenge: string, issued: Issued): void {
    const now = this.deps.clock.now();
    for (const [c, i] of this.issued) if (i.expires <= now) this.issued.delete(c);
    // Few challenges are live at once; the oldest go first, so a page asking in a loop cannot grow the map.
    while (this.issued.size >= MAX_ISSUED) {
      const oldest = this.issued.keys().next().value;
      if (oldest === undefined) break;
      this.issued.delete(oldest);
    }
    this.issued.set(challenge, issued);
  }

  /** Takes an issued challenge: each one is good for one use, before it expires. */
  private take(challenge: string, kind: Issued["kind"]): Issued {
    const issued = this.issued.get(challenge);
    this.issued.delete(challenge);
    if (issued === undefined) throw new SignatureError("that passkey challenge was not issued here, or was already used; try again");
    if (issued.expires <= this.deps.clock.now()) throw new SignatureError("the passkey prompt took too long; try again");
    if (issued.kind !== kind) throw new SignatureError(`that challenge was issued for a ${issued.kind}, not a ${kind}`);
    return issued;
  }
}

/**
 * The client data of a browser's passkey response. The response comes from a
 * request body or a stored file, so it may have any shape: client data that is
 * not a JSON object in base64url text is a SignatureError, never another error.
 */
function clientData(response: unknown): { readonly challenge?: unknown; readonly origin?: unknown } {
  const encoded = (response as { response?: { clientDataJSON?: unknown } | null } | null | undefined)?.response?.clientDataJSON;
  if (typeof encoded === "string") {
    try {
      const data: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
      if (typeof data === "object" && data !== null && !Array.isArray(data)) return data;
    } catch {
      // reported below
    }
  }
  throw new SignatureError("the passkey response cannot be read");
}

/**
 * An assertion from a request body as the type the signer checks. The body's
 * schema only says it is an object: the signer refuses one it cannot read, and
 * the WebAuthn library checks its fields.
 */
export function assertionOf(body: Readonly<Record<string, unknown>>): AuthenticationResponseJSON {
  return body as unknown as AuthenticationResponseJSON;
}

/**
 * The assertion of an answer that no client sent. One with a `scheme` is
 * refused before its challenge is looked at: a stored answer is told to be an
 * app key's by that field, so no passkey's may have it. The app's own form has
 * no client data, so `clientChallenge` refuses it.
 */
function passkeyAssertion(sent: AnswerAssertion): AuthenticationResponseJSON {
  if (typeof sent === "object" && sent !== null && "scheme" in sent) throw new SignatureError("the passkey response cannot be read: it has a scheme");
  return sent as AuthenticationResponseJSON;
}

/** The challenge a browser's response answers; a response without a readable one is a SignatureError. */
function clientChallenge(response: unknown): string {
  const { challenge } = clientData(response);
  if (typeof challenge !== "string") throw new SignatureError("the passkey response has no readable challenge");
  return challenge;
}

/** The page a browser's response was made on, or "" when its client data names none. */
function clientOrigin(response: unknown): string {
  const { origin } = clientData(response);
  return typeof origin === "string" ? origin : "";
}

async function verifyAssertion(
  assertion: AuthenticationResponseJSON,
  challenge: string,
  origin: string,
  rpId: string,
  key: SigningKey,
  counter: number,
): Promise<{ newCounter: number }> {
  if (assertion.id !== key.id) throw new SignatureError("this was signed with another passkey than the registered one");
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: assertion,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpId,
      requireUserVerification: true,
      credential: {
        id: key.id,
        publicKey: new Uint8Array(Buffer.from(key.publicKey, "base64url")),
        counter,
        ...(key.transports !== undefined ? { transports: key.transports as never } : {}),
      },
    });
  } catch (error) {
    throw new SignatureError(`the signature does not verify: ${(error as Error).message}`);
  }
  if (!verification.verified) throw new SignatureError("the signature does not verify");
  return { newCounter: verification.authenticationInfo.newCounter };
}

export type SignatureCheck = { readonly state: "signed" } | { readonly state: "unsigned" } | { readonly state: "invalid"; readonly why: string };

/**
 * Checks a stored answer's signature from the files alone: the challenge is
 * rebuilt from the decision as it is now and the answer as recorded, so an
 * answer or question changed after signing no longer verifies. The key is
 * found by its id: the local passkey (bound to http://localhost) or a remote
 * passkey (bound to the ts.net origin it was registered on). A signature
 * made on any other origin never counts.
 *
 * An assertion with the scheme `device-key` was signed by the mobile app, and
 * its key is looked for among the app's only (`appKeys`); any other is looked
 * for among the passkeys only.
 */
export async function checkSignedAnswer(decision: Decision, passkeys: PasskeyStore, remoteKeys?: RemoteKeyStore, appKeys?: Pick<DeviceKeyStore, "list">): Promise<SignatureCheck> {
  const answer = decision.answer;
  if (answer?.signature === undefined) return { state: "unsigned" };
  // The challenge is rebuilt from the stored digest, so the content must still have that digest.
  if (!digestHolds(decision)) return { state: "invalid", why: CHANGED_AFTER_SIGNING };
  if (answer.signature.assertion.scheme === DEVICE_SCHEME) return checkDeviceAnswer(decision, answer, answer.signature, appKeys);
  const local = await passkeys.read().catch(() => undefined);
  const remote = local?.id === answer.signature.credentialId ? undefined : (await remoteKeys?.list().catch(() => []))?.find((k) => k.id === answer.signature?.credentialId);
  if (local === undefined && remote === undefined) return { state: "invalid", why: "no passkey is registered" };
  if (local?.id !== answer.signature.credentialId && remote === undefined) return { state: "invalid", why: "signed with another passkey than the registered one" };
  const assertion = answer.signature.assertion as unknown as AuthenticationResponseJSON;
  try {
    const origin = clientOrigin(assertion);
    if (remote === undefined) {
      if (!ORIGIN.test(origin)) return { state: "invalid", why: `signed on ${origin || "an unknown page"}, not the local inbox` };
    } else if (origin !== remote.origin) {
      return { state: "invalid", why: `signed on ${origin || "an unknown page"}, not ${remote.origin} where that passkey was registered` };
    }
    const key = (remote ?? local) as SigningKey;
    const rebuilt = storedChallenge(decision, answer, answer.signature);
    if ("why" in rebuilt) return { state: "invalid", why: rebuilt.why };
    const { challenge } = rebuilt;
    // The counter was checked when the answer was signed; here only the signature itself is.
    await verifyAssertion(assertion, challenge, origin, remote?.rpId ?? RP_ID, key, 0);
    return { state: "signed" };
  } catch (error) {
    return { state: "invalid", why: (error as Error).message };
  }
}

type StoredAnswer = NonNullable<Decision["answer"]>;

/** The challenge a stored answer must have been signed over, from the decision and the answer as they are now; or why no signature can count on it. */
function storedChallenge(decision: Decision, answer: StoredAnswer, signature: AnswerSignature): { readonly challenge: string } | { readonly why: string } {
  const nonce = Buffer.from(signature.nonce, "base64url");
  const { batch } = signature;
  if (batch !== undefined) {
    const why = batchAnswerProblem(decision, answer.chosen, answer.note, batch);
    if (why !== undefined) return { why };
  }
  const bytes = batch !== undefined ? batchChallenge(nonce, batch) : answerChallenge(nonce, decision, answer.chosen, answer.note);
  return { challenge: Buffer.from(bytes).toString("base64url") };
}

/**
 * Checks a stored answer the mobile app signed. Its counter was used when the
 * answer was signed and is not compared again, and the app's client is not
 * asked for: a key outlives its client until it is removed.
 */
async function checkDeviceAnswer(decision: Decision, answer: StoredAnswer, signature: AnswerSignature, appKeys: Pick<DeviceKeyStore, "list"> | undefined): Promise<SignatureCheck> {
  const stored = readStoredDeviceAssertion(signature.assertion);
  if (stored === undefined) return { state: "invalid", why: "the app's stored signature cannot be read" };
  // The error names the file's path, so it is not passed on.
  const keys = await appKeys?.list().catch(() => undefined);
  if (keys === undefined) return { state: "invalid", why: "the app's signing keys could not be read" };
  const key = keys.find((k) => k.id === signature.credentialId);
  if (key === undefined) return { state: "invalid", why: "signed with a signing key of the app that is not registered" };
  const rebuilt = storedChallenge(decision, answer, signature);
  if ("why" in rebuilt) return { state: "invalid", why: rebuilt.why };
  const signed = checkDeviceSignature(key.publicKey, stored.signature, { origin: key.origin, challenge: rebuilt.challenge, counter: stored.counter });
  return signed ? { state: "signed" } : { state: "invalid", why: "the app's signature does not verify" };
}

/** A fact as `checkSignedRuling` reads it: its id, its exact text and any stored ruling. */
export interface RulingFact {
  readonly id: string;
  readonly text: string;
  readonly ruling?: (RulingSignature & { readonly at: string }) | undefined;
}

/**
 * Checks a fact's stored owner ruling from the files alone: the challenge is
 * rebuilt from the repo, the fact's id and text as they are now and the
 * ruling's time, so a ruling whose fact changed no longer verifies. The key is
 * found by its id, as `checkSignedAnswer` finds it: the Mac's passkey counts
 * only on the localhost page, a device's only on the exact origin it was
 * registered on.
 */
export async function checkSignedRuling(repo: string, fact: RulingFact, keys: RulingKeys): Promise<SignatureCheck> {
  const ruling = fact.ruling;
  if (ruling === undefined) return { state: "unsigned" };
  const key = rulingKeyOf(keys, ruling.credentialId);
  if (key === undefined) {
    if (keys.unreadable.length > 0) return { state: "invalid", why: "the owner's keys cannot be read" };
    const none = keys.local === undefined && keys.remote.length === 0;
    return { state: "invalid", why: none ? "no passkey is registered" : "signed with another passkey than the registered one" };
  }
  try {
    const assertion = ruling.assertion as unknown as AuthenticationResponseJSON;
    const origin = clientOrigin(assertion);
    if (key.origin === undefined) {
      if (!ORIGIN.test(origin)) return { state: "invalid", why: "not signed on the localhost page" };
    } else if (origin !== key.origin) {
      return { state: "invalid", why: "not signed on the page that passkey was registered on" };
    }
    const nonce = Buffer.from(ruling.nonce, "base64url");
    const challenge = Buffer.from(rulingChallenge(nonce, { repo, id: fact.id, text: fact.text, at: ruling.at })).toString("base64url");
    // The counter was checked when the ruling was signed; here only the signature itself is.
    await verifyAssertion(assertion, challenge, origin, key.rpId ?? RP_ID, { id: key.id, publicKey: key.publicKey, counter: 0 }, 0);
    return { state: "signed" };
  } catch {
    return { state: "invalid", why: "the signature does not verify over this fact" };
  }
}

const ownerSignatureSchema = z.strictObject({ credentialId: z.string(), nonce: z.string(), assertion: z.record(z.string(), z.unknown()) });

/**
 * Checks a stored signature of the owner's from the files alone, over the
 * challenge `challengeOf` rebuilds from what is stored now. Only the Mac's
 * passkey counts, read from `passkey.json` and never from its public copy, and
 * only for a signature made on the localhost page. `what` names what was signed.
 */
async function checkMacSignature(stored: unknown, challengeOf: (nonce: Uint8Array) => Uint8Array, what: string, passkeys: PasskeyStore): Promise<SignatureCheck> {
  if (stored === undefined) return { state: "unsigned" };
  const { data: signature } = ownerSignatureSchema.safeParse(stored);
  if (signature === undefined) return { state: "invalid", why: "the stored signature cannot be read" };
  let key: PasskeyRecord | undefined;
  try {
    key = await passkeys.read();
  } catch {
    return { state: "invalid", why: "the Mac's passkey cannot be read" };
  }
  if (key === undefined) return { state: "invalid", why: "no passkey is registered" };
  if (key.id !== signature.credentialId) return { state: "invalid", why: "signed with another passkey than the registered one" };
  try {
    const assertion = signature.assertion as unknown as AuthenticationResponseJSON;
    const origin = clientOrigin(assertion);
    if (!ORIGIN.test(origin)) return { state: "invalid", why: "not signed on the localhost page" };
    const nonce = Buffer.from(signature.nonce, "base64url");
    // Another spelling of the same bytes is a changed file too.
    if (nonce.toString("base64url") !== signature.nonce) return { state: "invalid", why: "the stored nonce was changed" };
    const challenge = Buffer.from(challengeOf(nonce)).toString("base64url");
    // The counter was checked when this was signed; here only the signature itself is.
    await verifyAssertion(assertion, challenge, origin, RP_ID, key, 0);
    return { state: "signed" };
  } catch {
    return { state: "invalid", why: `the signature does not verify over this ${what}` };
  }
}

/**
 * Checks a draft's stored approval, as `checkMacSignature` says: one whose
 * draft, revision, hash or time changed no longer verifies.
 */
export function checkSignedApproval(approval: DraftApprovalContent & { readonly signature: OwnerSignature }, passkeys: PasskeyStore): Promise<SignatureCheck> {
  return checkMacSignature(approval.signature, (nonce) => draftApprovalChallenge(nonce, approval), "approval", passkeys);
}

/** Checks a stored entry of an environment, as `checkMacSignature` says: one with any changed part no longer verifies. */
export function checkSignedEnvironmentSecret(entry: EnvironmentSecretContent & { readonly signature?: unknown }, passkeys: PasskeyStore): Promise<SignatureCheck> {
  return checkMacSignature(entry.signature, (nonce) => environmentSecretChallenge(nonce, entry), "entry", passkeys);
}

/** Checks a stored broker command of an environment, as `checkMacSignature` says: one with any changed part no longer verifies. */
export function checkSignedEnvironmentCommand(command: EnvironmentCommandContent & { readonly signature?: unknown }, passkeys: PasskeyStore): Promise<SignatureCheck> {
  return checkMacSignature(command.signature, (nonce) => environmentCommandChallenge(nonce, command), "command", passkeys);
}

/** Checks a stored binding of an environment, as `checkMacSignature` says: one with any changed part no longer verifies. */
export function checkSignedEnvironmentBinding(binding: EnvironmentBindingContent & { readonly signature?: unknown }, passkeys: PasskeyStore): Promise<SignatureCheck> {
  return checkMacSignature(binding.signature, (nonce) => environmentBindingChallenge(nonce, binding), "binding", passkeys);
}

/** Checks a signature over the removal of a track's binding, as `checkMacSignature` says. */
export function checkSignedEnvironmentUnbinding(unbinding: EnvironmentUnbindingContent & { readonly signature?: unknown }, passkeys: PasskeyStore): Promise<SignatureCheck> {
  return checkMacSignature(unbinding.signature, (nonce) => environmentUnbindingChallenge(nonce, unbinding), "removal", passkeys);
}

/**
 * Why a stored batch answer cannot count on `decision`, if it cannot: only
 * the decision's own entry is checked; the others count for nothing here.
 */
function batchAnswerProblem(decision: Decision, chosen: string, note: string, batch: readonly BatchEntry[]): string | undefined {
  if (!isTrustDecision(decision)) return "a batch answer counts only on a trust decision";
  if (note !== "") return "a batch answer has no note";
  for (let i = 1; i < batch.length; i++) {
    if (!((batch[i - 1]?.id ?? "") < (batch[i]?.id ?? ""))) return "the batch list is not in order";
  }
  const own = batch.find((e) => e.id === decision.posted.id);
  if (own === undefined) return "the batch does not name this decision";
  if (own.digest !== decision.digest) return "the batch names another version of this decision";
  if (own.chosen !== chosen) return "the batch names another answer for this decision";
  return undefined;
}
