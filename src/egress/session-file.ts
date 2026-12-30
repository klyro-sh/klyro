import { randomBytes, randomInt } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import { createServer } from "node:net";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { DNS_NAME, ENVIRONMENT_NAME, isRepoKey, isTrackKey } from "../environments/model.js";
import { isNotFound, PRIVATE_DIR_MODE, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import type { Env } from "../paths.js";
import { SECRET_NAME } from "../secret-store/store.js";
import { SAFE_NAME, sessionDir } from "../sessions/activity.js";
import { SESSION_PORTS } from "./addresses.js";
import { parseAllowlist } from "./allowlist.js";

/**
 * The file that tells Klyro's egress proxy about one session: its port, its
 * token and the hosts it may reach, and, for a session with an environment,
 * which one (SPEC.md "The egress proxy"). Whoever reads
 * it can use that session's port, so nothing here puts the token, or any other
 * text of a file, in an error or a reason. `klyro egress serve` reads the files
 * (serve.ts). While `sessions.network.egressProxy` is on, a worker's start makes
 * one, a restore renews it and a stop removes it (src/sessions/service.ts).
 */

const PORT_COUNT = SESSION_PORTS.last - SESSION_PORTS.first + 1;
const TOKEN_BYTES = 32;
export const MAX_FILE_BYTES = 64 * 1024;
const MAX_HOSTS = 1_000;
const MAX_NAMES = 50;
const LOCK_WAIT_MS = 10_000;

const portSchema = z.number().int().min(1024).max(65_535);
const secretName = z.string().regex(SECRET_NAME);
const secretsSchema = z.strictObject({
  environment: z.string().regex(ENVIRONMENT_NAME),
  track: z.string().refine(isTrackKey),
  repo: z.string().refine(isRepoKey),
  names: z.array(secretName).min(1).max(MAX_NAMES),
  hosts: z.array(z.string().refine((host) => DNS_NAME.test(host.replace(/^\*\./, "")))).min(1).max(MAX_HOSTS),
});
const fileSchema = z.strictObject({
  version: z.literal(1),
  port: portSchema,
  token: z.string().min(32).max(256),
  hosts: z.array(z.string()).max(MAX_HOSTS),
  secrets: secretsSchema.optional(),
});

/** Why a file is bad, in Klyro's own words: never a text of the file or of a parser. */
export type EgressFileProblem =
  | "no-access"
  | "folder-is-a-link"
  | "not-in-a-folder"
  | "link"
  | "socket-or-device"
  | "fifo"
  | "folder"
  | "not-a-regular-file"
  | "more-than-one-link"
  | "owner"
  | "mode"
  | "too-large"
  | "not-json"
  | "fields"
  | "version"
  | "port"
  | "token"
  | "hosts"
  | "host"
  | "secrets";

/** The session's environment, as its start found it. It holds no value, and widens nothing: a host here that the file's own `hosts` do not allow is refused. */
export interface EgressFileSecrets {
  readonly environment: string;
  /** The track and the repo whose binding gives the environment, as `environments.json` writes them. */
  readonly track: string;
  readonly repo: string;
  /** The names of the environment's secrets. */
  readonly names: readonly string[];
  /** The hosts of those secrets: exact names, and `*.` before one. */
  readonly hosts: readonly string[];
}

export interface EgressFileContent {
  readonly port: number;
  readonly token: string;
  readonly hosts: readonly string[];
  /** Missing for a session without an environment. */
  readonly secrets?: EgressFileSecrets | undefined;
}

/** `stat` is the open handle's, taken before the content was read, so a later one tells whether the file changed since. */
export type EgressFileRead =
  | ({ readonly kind: "ok"; readonly stat: BigIntStats } & EgressFileContent)
  | {
      readonly kind: "bad";
      readonly reason: EgressFileProblem;
      /** Only when the file itself was in order and its content named a usable one. */
      readonly port?: number;
      /** Missing when the file could not be opened. */
      readonly stat?: BigIntStats;
    }
  | { readonly kind: "missing" };

export interface EgressFileHandle {
  stat(options: { bigint: true }): Promise<BigIntStats>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

/** What a read asks the system; tests replace it. */
export interface EgressFileSystem {
  open(path: string, flags: number): Promise<EgressFileHandle>;
  /** The user the file must belong to. */
  uid(): number;
}

const nodeFiles: EgressFileSystem = {
  open: (path, flags) => open(path, flags),
  uid: () => process.getuid?.() ?? -1,
};

export function egressFile(stateDir: string, session: string): string {
  return join(sessionDir(stateDir, session), "egress.json");
}

/** What a failed open says about the file; undefined for an error of the machine, such as EMFILE. */
export function openProblem(error: unknown): EgressFileProblem | undefined {
  const { code, errno } = error as NodeJS.ErrnoException;
  if (code === "EACCES" || code === "EPERM") return "no-access";
  if (code === "ELOOP") return "link";
  if (code === "ENOTDIR") return "not-in-a-folder";
  // macOS answers EOPNOTSUPP for a socket, which Node has no code for.
  if (code === "ENXIO" || errno === -osConstants.errno.EOPNOTSUPP) return "socket-or-device";
  return undefined;
}

function statProblem(info: BigIntStats, uid: number): EgressFileProblem | undefined {
  if (info.isFIFO()) return "fifo";
  if (info.isDirectory()) return "folder";
  if (!info.isFile()) return "not-a-regular-file";
  if (info.nlink !== 1n) return "more-than-one-link";
  if (info.uid !== BigInt(uid)) return "owner";
  if ((info.mode & 0o077n) !== 0n) return "mode";
  return info.size > BigInt(MAX_FILE_BYTES) ? "too-large" : undefined;
}

/** The handle's text, or undefined when the file grew past the limit since its stat. */
export async function readText(handle: Pick<EgressFileHandle, "read">): Promise<string | undefined> {
  const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return length > MAX_FILE_BYTES ? undefined : buffer.toString("utf8", 0, length);
}

type Parsed = ({ readonly kind: "ok" } & EgressFileContent) | { readonly kind: "bad"; readonly reason: EgressFileProblem; readonly port?: number };

function parseContent(text: string): Parsed {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { kind: "bad", reason: "not-json" };
  }
  const named = portSchema.safeParse((raw as { port?: unknown } | null)?.port);
  const bad = (reason: EgressFileProblem): Parsed => ({ kind: "bad", reason, ...(named.success ? { port: named.data } : {}) });
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    return bad(field === "version" || field === "port" || field === "token" || field === "hosts" || field === "secrets" ? field : "fields");
  }
  const { port, token, hosts, secrets } = parsed.data;
  try {
    parseAllowlist(hosts);
  } catch {
    return bad("host");
  }
  return { kind: "ok", port, token, hosts, ...(secrets === undefined ? {} : { secrets }) };
}

/**
 * Reads a session's file, checked on the open handle before anything of it is
 * parsed. A file that is wrong is `bad`, never an error; an error of the
 * machine, such as too many open files, is thrown.
 */
export async function readEgressFile(stateDir: string, session: string, files: EgressFileSystem = nodeFiles): Promise<EgressFileRead> {
  let handle: EgressFileHandle;
  try {
    // O_NOFOLLOW covers only the last name of the path.
    const folder = await lstat(sessionDir(stateDir, session));
    if (folder.isSymbolicLink()) return { kind: "bad", reason: "folder-is-a-link" };
    if (!folder.isDirectory()) return { kind: "bad", reason: "not-in-a-folder" };
    handle = await files.open(egressFile(stateDir, session), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isNotFound(error)) return { kind: "missing" };
    const reason = openProblem(error);
    if (reason === undefined) throw error;
    return { kind: "bad", reason };
  }
  try {
    const stat = await handle.stat({ bigint: true });
    const reason = statProblem(stat, files.uid());
    if (reason !== undefined) return { kind: "bad", reason, stat };
    const text = await readText(handle);
    return text === undefined ? { kind: "bad", reason: "too-large", stat } : { ...parseContent(text), stat };
  } finally {
    await handle.close();
  }
}

/** Whether the system gave `error`, such as EMFILE: only then does Node set its number. A `code` alone can be anybody's. */
function isMachineError(error: unknown): boolean {
  return typeof (error as NodeJS.ErrnoException | undefined)?.errno === "number";
}

/**
 * The names of the secrets that the egress file of the worker's session in
 * `env` names, whether or not their entries still count: its shell can still
 * hold their placeholders. None for any other caller, and none when the file
 * cannot be read: a placeholder opens nothing, so that must stop no work. Any
 * other error is a mistake in the code and is thrown, so that it cannot turn
 * the check off unseen.
 */
export async function workerSecretNames(stateDir: string, env: Env, files?: EgressFileSystem): Promise<readonly string[]> {
  const session = env.KLYRO_SESSION;
  if (env.KLYRO_ROLE !== "worker" || session === undefined || !SAFE_NAME.test(session)) return [];
  try {
    const read = await readEgressFile(stateDir, session, files);
    return read.kind === "ok" ? (read.secrets?.names ?? []) : [];
  } catch (error) {
    if (isMachineError(error)) return [];
    throw error;
  }
}

/** Whether nothing listens on `port` of 127.0.0.1, found out by listening there for a moment. */
export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolve(false);
      else reject(error);
    });
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

export interface EgressFileOptions {
  readonly stateDir: string;
  readonly session: string;
  /** Entries in the form of `sessions.network.allow`. */
  readonly hosts: readonly string[];
  /** Without it the file names no environment, also when it did before. */
  readonly secrets?: EgressFileSecrets | undefined;
  readonly clock: Clock;
  readonly files?: EgressFileSystem;
}

export interface CreateEgressFileOptions extends EgressFileOptions {
  /** `portFree`, unless a test passes its own. */
  readonly portFree?: (port: number) => Promise<boolean>;
}

/** What the session's commands need to use the proxy. */
export type EgressAccess = Pick<EgressFileContent, "port" | "token">;

function checkHosts(hosts: readonly string[]): void {
  parseAllowlist(hosts);
  if (hosts.length > MAX_HOSTS) throw new Error(`${hosts.length} hosts are more than the ${MAX_HOSTS} the egress proxy takes for one session; shorten sessions.network.allow`);
}

/** Refuses a part that `readEgressFile` would refuse, and quotes nothing of it. */
function checkSecrets(secrets: EgressFileSecrets | undefined): void {
  if (secrets !== undefined && !secretsSchema.safeParse(secrets).success) {
    throw new Error("the environment, track, repo, secret names or hosts for the session's egress file break a rule; nothing was written");
  }
}

/** The part as text, its fields always in the same order. */
const secretsText = (secrets: EgressFileSecrets | undefined): string => {
  if (secrets === undefined) return "";
  const { environment, track, repo, names, hosts } = secrets;
  return JSON.stringify({ environment, track, repo, names, hosts });
};

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((text, i) => text === b[i]);

/** Whether two files give a session the same hosts and the same environment. */
const sameReach = (a: Pick<EgressFileContent, "hosts" | "secrets">, b: Pick<EgressFileContent, "hosts" | "secrets">): boolean =>
  sameList(a.hosts, b.hosts) && secretsText(a.secrets) === secretsText(b.secrets);

export const sameEgressContent = (a: EgressFileContent, b: EgressFileContent): boolean => a.port === b.port && a.token === b.token && sameReach(a, b);

/** The file's text; throws when `readEgressFile` would refuse it for its size. */
function render({ port, token, hosts, secrets }: EgressFileContent): string {
  const text = `${JSON.stringify({ version: 1, port, token, hosts, ...(secrets === undefined ? {} : { secrets }) })}\n`;
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) {
    const shorten = secrets === undefined ? "sessions.network.allow" : "sessions.network.allow or the hosts of the environment's secrets";
    throw new Error(`the hosts are too long for one session's egress file (${MAX_FILE_BYTES} bytes); shorten ${shorten}`);
  }
  return text;
}

function withPortsLock<T>(options: EgressFileOptions, fn: () => Promise<T>): Promise<T> {
  return withLock(join(options.stateDir, "egress-ports.lock"), { clock: options.clock, waitMs: LOCK_WAIT_MS }, fn);
}

/** Whether the session's folder is there; throws when something else is in its place, which a write would follow or replace. */
async function hasFolder(options: EgressFileOptions): Promise<boolean> {
  try {
    if ((await lstat(sessionDir(options.stateDir, options.session))).isDirectory()) return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
  throw new Error(`the folder of session ${options.session} is not a real folder; remove what is in its place`);
}

/** The ports the files of every other session name, a bad file's too when it could be read. */
async function portsOfOthers({ stateDir, session, files }: EgressFileOptions): Promise<Set<number>> {
  const names = await readdir(join(stateDir, "sessions")).catch((error: unknown) => {
    if (isNotFound(error)) return [];
    throw error;
  });
  const ports = new Set<number>();
  for (const name of names) {
    if (name === session || !SAFE_NAME.test(name)) continue;
    const read = await readEgressFile(stateDir, name, files);
    if (read.kind !== "missing" && read.port !== undefined) ports.add(read.port);
  }
  return ports;
}

async function pickPort(taken: ReadonlySet<number>, isFree: (port: number) => Promise<boolean>): Promise<number> {
  const start = randomInt(PORT_COUNT);
  for (let i = 0; i < PORT_COUNT; i++) {
    const port = SESSION_PORTS.first + ((start + i) % PORT_COUNT);
    if (!taken.has(port) && (await isFree(port))) return port;
  }
  throw new Error(`no port from ${SESSION_PORTS.first} to ${SESSION_PORTS.last} is free for the session's egress proxy; stop a session or a program that holds one`);
}

/**
 * Makes the file for a session's start, with a new token and a port no other
 * session's file names, and replaces the one an earlier run left. The caller
 * holds `sessions.lock`, as `SessionService.locked` does for a start, so that
 * a stop cannot remove the folder in between. The lock of the ports is taken
 * here, always after that one.
 */
export async function createEgressFile(options: CreateEgressFileOptions): Promise<EgressAccess> {
  const { stateDir, session, hosts, secrets } = options;
  checkHosts(hosts);
  checkSecrets(secrets);
  return withPortsLock(options, async () => {
    const port = await pickPort(await portsOfOthers(options), options.portFree ?? portFree);
    const token = randomBytes(TOKEN_BYTES).toString("base64url");
    const text = render({ port, token, hosts, secrets });
    if (!(await hasFolder(options))) await mkdir(sessionDir(stateDir, session), { recursive: true, mode: PRIVATE_DIR_MODE });
    await writeFileAtomic(egressFile(stateDir, session), text);
    return { port, token };
  });
}

/**
 * Brings the hosts and the environment of a session's file up to date for a restore, and keeps its
 * port and token, which the session's settings name. Throws, and writes
 * nothing, when the file is missing or bad. The caller holds `sessions.lock`,
 * as `SessionService.locked` does for a restore, so that a stop cannot remove
 * the folder in between. The lock of the ports is taken here, always after
 * that one.
 */
export async function renewEgressFile(options: EgressFileOptions): Promise<EgressAccess> {
  const { stateDir, session, hosts, secrets, files } = options;
  checkHosts(hosts);
  checkSecrets(secrets);
  return withPortsLock(options, async () => {
    const read = await readEgressFile(stateDir, session, files);
    if (read.kind !== "ok") {
      throw new Error(`the egress file of session ${session} is ${read.kind === "bad" ? `bad (${read.reason})` : "missing"}; start the session again`);
    }
    const { port, token } = read;
    if (sameReach({ hosts, secrets }, read)) return { port, token };
    const text = render({ port, token, hosts, secrets });
    // The write would make a missing folder again, for a session that was stopped.
    if (!(await hasFolder(options))) throw new Error(`the folder of session ${session} is gone; start the session again`);
    await writeFileAtomic(egressFile(stateDir, session), text);
    return { port, token };
  });
}

/** Removes a session's file, if there is one: the proxy then closes its port, and its token is of no more use. */
export async function removeEgressFile(stateDir: string, session: string): Promise<void> {
  try {
    await unlink(egressFile(stateDir, session));
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}
