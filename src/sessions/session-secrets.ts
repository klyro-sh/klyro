import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type After, realAfter } from "../clock.js";
import { type Allowlist, parseAllowlist } from "../egress/allowlist.js";
import { type EgressFileSecrets, readEgressFile } from "../egress/session-file.js";
import type { EnvironmentSecret, EnvironmentStore } from "../environments/store.js";
import { isNotFound } from "../fsutil.js";
import { parseRepoName } from "../github/refs.js";
import type { Env } from "../paths.js";
import { type TicketRef, ticketIdentity, ticketRepo } from "../refs.js";
import { CLAUDE_CODE_CONFIG_VARIABLE } from "../runtimes/credentials.js";
import type { KnownRuntime } from "../runtimes/index.js";
import { DEFAULT_RUNTIME_ID } from "../runtimes/types.js";
import type { SecretStore } from "../secret-store/store.js";
import { SAFE_NAME } from "./activity.js";
import { namedFolderProblem } from "./credential-files.js";
import { launchRecordFile, launchRecordSchema, SessionError } from "./launch-file.js";
import type { SessionRecord, SessionRegistry } from "./registry.js";
import { type Tmux, TMUX_SOCKET } from "./tmux.js";

/**
 * Which secrets a worker's egress file names (SPEC.md "Who gets secrets"), and
 * the rule that a session with secrets and a worker whose network does not go
 * through Klyro's proxy never run at the same time. Notes and errors hold
 * names, hosts and Klyro's own words, never a value.
 */

/** Where a worker's secrets come from: the owner's environments and the store of the values. */
export interface SecretSources {
  readonly environments: Pick<EnvironmentStore, "forTicket">;
  readonly store: Pick<SecretStore, "readAll">;
  /** Runs the time limit of the store's read; `realAfter`, unless a test passes its own. */
  readonly after?: After;
}

/** The part of a worker's egress file, missing when it gets no secrets, and what the owner should know about it. */
export interface SecretsLookup {
  readonly secrets?: EgressFileSecrets;
  /** Each secret of `secrets` that has a value, with the hosts of its own entry; `secrets.hosts` joins those of all. */
  readonly usable?: readonly Pick<EnvironmentSecret, "secret" | "hosts">[];
  readonly notes: readonly string[];
}

export const NO_SECRETS: SecretsLookup = { notes: [] };

const STORE_LIMIT_MS = 30_000;
const HTTPS_PORT = 443;
const WORKER_PREFIX = "klyro-worker-";

/** The names in the secret store; the values are dropped at once. */
async function storedNames({ store, after = realAfter }: SecretSources, environment: string): Promise<ReadonlySet<string>> {
  let cancel = (): void => {};
  const late = new Promise<never>((_, reject) => {
    cancel = after(STORE_LIMIT_MS, () => reject(new Error("too late")));
  });
  try {
    return await Promise.race([store.readAll().then((values) => new Set(values.keys())), late]);
  } catch {
    // The first error is dropped, not kept as the cause: its text could hold anything.
    throw new SessionError(`Klyro cannot read its secret store, so this worker does not start without the secrets of ${environment}; \`klyro secret list\` says why`);
  } finally {
    cancel();
  }
}

/** Whether `list` lets a request go to a secret's host, which may be a wildcard. */
export const reaches = (list: Allowlist, host: string): boolean => (host.startsWith("*.") ? list.allowsBelow(host.slice(1), HTTPS_PORT) : list.allows(host, HTTPS_PORT));

const sortedOnce = (texts: readonly string[]): string[] => [...new Set(texts)].sort();

/**
 * The secrets of a worker for `ticket` on `track` that reaches `hosts` through
 * the proxy. Throws, and the worker then does not start, when the environments
 * or the store cannot be read. The caller holds no lock: the store may keep it waiting.
 */
export async function lookUpSecrets(sources: SecretSources, worker: { readonly track: TicketRef; readonly ticket: TicketRef; readonly hosts: readonly string[]; readonly env: Env }): Promise<SecretsLookup> {
  const repo = parseRepoName(ticketRepo(worker.ticket));
  const found = await sources.environments.forTicket(worker.track, repo);
  if (found.kind === "none") return NO_SECRETS;
  if (found.kind === "refused") return { notes: [`no secrets: ${found.why}`] };
  const refused = found.refused.map(({ secret, why }) => `no secret ${secret}: ${why}`);
  if (found.secrets.length === 0) return { notes: refused };
  const problem = namedFolderProblem(CLAUDE_CODE_CONFIG_VARIABLE, worker.env[CLAUDE_CODE_CONFIG_VARIABLE]);
  if (problem !== undefined) return { notes: [...refused, `no secrets: ${problem}`] };
  const stored = await storedNames(sources, found.name);
  const allowed = parseAllowlist(worker.hosts);
  const notesOf = ({ secret, hosts }: EnvironmentSecret): string[] => [
    ...(stored.has(secret) ? [] : [`secret ${secret} has no value; store one with klyro secret set ${secret}`]),
    ...hosts.filter((host) => !reaches(allowed, host)).map((host) => `${host} of secret ${secret} is not in sessions.network.allow`),
  ];
  return {
    secrets: {
      environment: found.name,
      track: ticketIdentity(worker.track),
      repo,
      names: sortedOnce(found.secrets.map(({ secret }) => secret)),
      hosts: sortedOnce(found.secrets.flatMap(({ hosts }) => hosts)),
    },
    usable: found.secrets.filter(({ secret }) => stored.has(secret)).map(({ secret, hosts }) => ({ secret, hosts })),
    notes: [...refused, ...found.secrets.flatMap(notesOf)],
  };
}

/** A secret at a host that a start must have, or not happen (`ResumeStart.needs`). */
export interface NeededSecret {
  readonly secret: string;
  readonly host: string;
}

/** Throws when a start that `lookup` describes and that reaches `hosts` lacks one of `needs`. The text names the needed secret alone. */
export function refuseWithout(needs: readonly NeededSecret[], { secrets, usable = [], notes }: SecretsLookup, hosts: readonly string[]): void {
  const allowed = parseAllowlist(hosts);
  for (const { secret, host } of needs) {
    const entry = usable.find((e) => e.secret === secret);
    if (secrets === undefined) throw new SessionError(notes.find((note) => note.startsWith("no secrets")) ?? "its environment gives it no secret now");
    if (entry === undefined) throw new SessionError(`${secrets.environment} has no entry for ${secret} that counts, or the secret has no value`);
    if (!reaches(parseAllowlist(entry.hosts), host)) throw new SessionError(`the entry of ${secret} in ${secrets.environment} does not have the host ${host}`);
    if (!reaches(allowed, host)) throw new SessionError(`${host} is not in sessions.network.allow`);
  }
}

type Resolve = (id: string) => KnownRuntime;

/**
 * Whether a recorded worker runs on Codex in its sandbox, which takes no local
 * address, so it reaches no other session's port. False for whatever cannot be told.
 */
export async function onSandboxedCodex(stateDir: string, session: string, runtimeOf: Resolve): Promise<boolean> {
  try {
    const launch = launchRecordSchema.parse(JSON.parse(await readFile(launchRecordFile(stateDir, session), "utf8")));
    const runtime = runtimeOf(launch.runtime ?? DEFAULT_RUNTIME_ID);
    return launch.sandbox && runtime.kind === "codex" && runtime.parseLaunchArgs(launch.argv) !== undefined;
  } catch {
    return false;
  }
}

/** Where to look for the workers that run now. */
export interface WorkerLookup {
  readonly stateDir: string;
  readonly tmux: Pick<Tmux, "list">;
  readonly registry: Pick<SessionRegistry, "list" | "get">;
}

/** The first worker other than `self` that runs outside the proxy, if any; with no `self`, every running worker counts. Throws when that cannot be told. */
export async function workerOutside({ stateDir, tmux, registry }: WorkerLookup, self: string | undefined, runtimeOf: Resolve): Promise<{ readonly name: string; readonly record: SessionRecord | undefined } | undefined> {
  const records = await registry.list();
  for (const { name, alive } of await tmux.list()) {
    if (!alive || name === self || !name.startsWith(WORKER_PREFIX)) continue;
    if ((await readEgressFile(stateDir, name)).kind === "ok") continue;
    const record = records.find((r) => r.name === name);
    if (record === undefined || !(await onSandboxedCodex(stateDir, name, runtimeOf))) return { name, record };
  }
  return undefined;
}

/**
 * `found`, without its part while a worker outside the proxy runs, since that
 * one could reach this session's port with a token it read. The caller holds `sessions.lock`.
 */
export async function withoutWorkersOutside(host: WorkerLookup, self: string, found: SecretsLookup, runtimeOf: Resolve): Promise<SecretsLookup> {
  if (found.secrets === undefined) return found;
  const none = (note: string): SecretsLookup => ({ notes: [...found.notes, note] });
  let outside: Awaited<ReturnType<typeof workerOutside>>;
  try {
    outside = await workerOutside(host, self, runtimeOf);
  } catch {
    return none("no secrets: Klyro could not tell which workers run");
  }
  if (outside === undefined) return found;
  const { name, record } = outside;
  // `klyro session stop` finds only a session with a record.
  const end = record === undefined ? `end it with tmux -L ${TMUX_SOCKET} kill-session -t ${name}` : "stop it, then start this worker again";
  return none(`no secrets while ${name} runs, since its network does not go through Klyro's proxy; ${end}`);
}

/**
 * Refuses a worker outside the proxy while another session's egress file has a
 * part, also one that tmux no longer has: its port is still open. A file that
 * the machine cannot read counts as one. `reachesNone` is asked only then, and
 * spares a worker that can reach no session's port. The caller holds `sessions.lock`.
 */
export async function refuseBesideSecrets({ stateDir, registry }: WorkerLookup, self: string, reachesNone: () => Promise<boolean> = async () => false): Promise<void> {
  const names = await readdir(join(stateDir, "sessions")).catch((error: unknown) => {
    if (isNotFound(error)) return [];
    throw error;
  });
  for (const name of names) {
    if (name === self || !SAFE_NAME.test(name)) continue;
    const has = await readEgressFile(stateDir, name).then(
      (read) => read.kind === "ok" && read.secrets !== undefined,
      () => true,
    );
    if (!has) continue;
    if (await reachesNone()) return;
    const end = (await registry.get(name)) === undefined ? "the janitor removes what is left of it" : `run klyro session stop ${name} first`;
    throw new SessionError(`${name} has secrets, and this worker's network would not go through Klyro's proxy; ${end}`);
  }
}

/** What the detail of a `claimed` event ends with. */
export const secretsDetail = (notes: readonly string[]): string => (notes.length === 0 ? "" : `; secrets: ${notes.join("; ")}`);
