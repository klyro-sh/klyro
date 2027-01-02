import { chmod, mkdir, open, writeFile } from "node:fs/promises";
import { constants } from "node:os";
import { dirname } from "node:path";
import type { BigIntStats } from "node:fs";
import type { EgressProxyOptions } from "../src/egress/proxy.js";
import type { EgressSecretSources } from "../src/egress/serve-secrets.js";
import { egressFile, type EgressFileHandle, type EgressFileSecrets, type EgressFileSystem } from "../src/egress/session-file.js";
import type { EnvironmentSecret, TicketEnvironment } from "../src/environments/store.js";
import { type TicketRef, ticketIdentity } from "../src/refs.js";
import { FakeSecretStore } from "./fake-secret-store.js";

/** Shared by the suites of `klyro egress serve`. */

/** The token of a session's file. It names the session, so that a test can look for it in the log. */
export const tokenOf = (session: string): string => `MARKER-${session}-`.padEnd(43, "t");

export const content = (session: string, port: number, more: Record<string, unknown> = {}): string =>
  JSON.stringify({ version: 1, port, token: tokenOf(session), hosts: ["example.com"], ...more });

/** The part of a session's file that names its environment. */
export const part = (more: Partial<EgressFileSecrets> = {}): EgressFileSecrets => ({ environment: "prod", track: "acme/app#1", repo: "acme/app", names: ["openai"], hosts: ["api.example.com"], ...more });

export const entry = (secret: string, more: Partial<EnvironmentSecret> = {}): EnvironmentSecret => ({
  secret,
  hosts: ["api.example.com"],
  wildcard: false,
  header: "Authorization",
  prefix: "Bearer",
  variable: `${secret.toUpperCase().replaceAll("-", "_")}_KEY`,
  ...more,
});

/** Stands in for the owner's environments: every ticket gets `answer`. */
export class FakeEnvironments {
  answer: TicketEnvironment = { kind: "none" };
  /** What a read fails with, while it does. */
  failure: Error | undefined;
  /** Each ticket asked for, as its track and repo. */
  readonly asked: string[] = [];

  give(name: string, ...secrets: EnvironmentSecret[]): void {
    this.answer = { kind: "environment", name, binding: { kind: "track", target: "acme/app#1" }, secrets, refused: [], commands: [], refusedCommands: [] };
  }

  async forTicket(track: TicketRef, repo: string): Promise<TicketEnvironment> {
    this.asked.push(`${ticketIdentity(track)} ${repo}`);
    if (this.failure !== undefined) throw this.failure;
    return this.answer;
  }
}

/** For a server whose sessions have no secrets: whatever reads one of these fails its test. */
export const noSources = (): EgressSecretSources => {
  const asked = (): never => {
    throw new Error("a secret was asked for");
  };
  return { environments: { forTicket: asked }, store: { readAll: asked } };
};

export const fakeSources = () => ({ environments: new FakeEnvironments(), store: new FakeSecretStore() });

/** Writes a session's file as it is given, and returns its path. */
export async function put(stateDir: string, session: string, text: string, mode = 0o600): Promise<string> {
  const file = egressFile(stateDir, session);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
  await chmod(file, mode);
  return file;
}

export const failure = (code: string): Error => Object.assign(new Error(`${code}: MARKER of a message`), { code, errno: -((constants.errno as Record<string, number>)[code] ?? 1) });

const isOf = (path: string, session: string): boolean => path.endsWith(`/${session}/egress.json`);

/** The real files, but opening those `fails` gives an error for fails with it. */
export const failingOpen = (fails: (path: string) => Error | undefined): EgressFileSystem => ({
  uid: () => process.getuid?.() ?? -1,
  open: (path, flags) => {
    const error = fails(path);
    return error === undefined ? open(path, flags) : Promise.reject(error);
  },
});

export const failingOpenOf = (session: string, code: string): EgressFileSystem => failingOpen((path) => (isOf(path, session) ? failure(code) : undefined));

/** The real files, but the stat of `session`'s handle is changed by `change`, and `closed` runs after its close. */
export const watchedFiles = (session: string, { change, closed }: { change?: (stat: BigIntStats) => void; closed?: () => Promise<void> }): EgressFileSystem => ({
  uid: () => process.getuid?.() ?? -1,
  open: async (path, flags): Promise<EgressFileHandle> => {
    const handle = await open(path, flags);
    if (!isOf(path, session)) return handle;
    return {
      stat: async (options) => {
        const stat = await handle.stat(options);
        change?.(stat);
        return stat;
      },
      read: (...args) => handle.read(...args),
      close: async () => {
        await handle.close();
        await closed?.();
      },
    };
  },
});

/** Stands in for `startEgressProxy`, with ports that only it knows. */
export class FakePorts {
  /** The open instances, by port. */
  readonly open = new Map<number, EgressProxyOptions>();
  readonly started: EgressProxyOptions[] = [];
  /** Ports another program holds. */
  readonly held = new Set<number>();
  /** Ports whose close never settles, or fails. */
  readonly hanging = new Set<number>();
  readonly failing = new Set<number>();
  /** What happens while a port closes. */
  readonly closing = new Map<number, () => void>();

  readonly start = async (options: EgressProxyOptions) => {
    this.started.push(options);
    const { port } = options;
    if (this.held.has(port) || this.open.has(port)) {
      // As the real one does: a failed listen is reported twice.
      options.onError?.("EADDRINUSE");
      throw failure("EADDRINUSE");
    }
    this.open.set(port, options);
    return {
      port,
      close: async (): Promise<void> => {
        this.closing.get(port)?.();
        if (this.hanging.has(port)) return new Promise<void>(() => {});
        if (this.failing.has(port)) throw failure("EBADF");
        this.open.delete(port);
      },
    };
  };

  ports(): number[] {
    return [...this.open.keys()].sort();
  }
}
