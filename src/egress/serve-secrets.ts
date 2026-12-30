import type { Clock } from "../clock.js";
import type { EnvironmentSecret, EnvironmentStore } from "../environments/store.js";
import { parseTicketRef } from "../refs.js";
import type { SecretStore } from "../secret-store/store.js";
import type { EgressFileSecrets } from "./session-file.js";
import type { EgressSecrets } from "./tls-end.js";

/**
 * Where `klyro egress serve` gets the secrets of a session whose file names an
 * environment (SPEC.md "Injection"): which ones count from the owner's
 * environments, asked anew for each request, and their values from the secret
 * store, kept nowhere.
 */

/** A read starts only for a call younger than this: the instance's own limit for a request's values (`secretMs` in proxy.ts). */
const MAX_AGE_MS = 10_000;
/** From the end of a read to the next one. Who waits for the store's lock tries again every 500 ms (src/lock.ts), so others get it in between. */
const PAUSE_MS = 1_000;

/** What `klyro egress serve` reads beside the sessions' files, and only while a request needs it. */
export interface EgressSecretSources {
  readonly environments: Pick<EnvironmentStore, "forTicket">;
  readonly store: Pick<SecretStore, "readAll">;
}

/** Says which of the two could not be read, and nothing of the first error, whose text could hold anything. */
export class EgressSourceError extends Error {
  constructor(readonly code: "ENVIRONMENTS_UNREADABLE" | "SECRET_STORE_UNREADABLE") {
    super(code);
  }
}

/** How a read ended for the calls that waited for it. */
type Read =
  | { readonly kind: "values"; readonly startedAt: number; readonly values: ReadonlyMap<string, string> }
  | { readonly kind: "failed"; readonly startedAt: number }
  /** Every call was too old, so nothing was read. */
  | { readonly kind: "none" };

/** The calls that wait for the next read. */
interface Waiting {
  newest: number;
  readonly read: Promise<Read>;
  readonly settle: (read: Read) => void;
}

function newWaiting(newest: number): Waiting {
  let settle!: Waiting["settle"];
  const read = new Promise<Read>((resolve) => (settle = resolve));
  return { newest, read, settle };
}

/**
 * The one place where the process reads the secret store, for all instances:
 * one read at a time with a pause after each, which answers every call that
 * waited when it started. So no number of requests keeps the store's lock from
 * another session or from Klyro itself.
 */
export class SharedStoreReader {
  private waiting: Waiting | undefined;
  private running = false;

  constructor(
    private readonly store: EgressSecretSources["store"],
    private readonly clock: Clock,
  ) {}

  /** The value under `name`. Undefined when there is none, and for a call that no read started for in time. */
  async value(name: string): Promise<string | undefined> {
    const askedAt = this.clock.now();
    const waiting = (this.waiting ??= newWaiting(askedAt));
    waiting.newest = askedAt;
    void this.run();
    const read = await waiting.read;
    if (read.kind === "none" || read.startedAt - askedAt >= MAX_AGE_MS) return undefined;
    if (read.kind === "failed") throw new EgressSourceError("SECRET_STORE_UNREADABLE");
    return read.values.get(name);
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      // Lets the other calls of the same moment join the first read.
      await Promise.resolve();
      while (this.waiting !== undefined) {
        const { newest, settle } = this.waiting;
        this.waiting = undefined;
        const startedAt = this.clock.now();
        if (startedAt - newest >= MAX_AGE_MS) {
          settle({ kind: "none" });
          continue;
        }
        settle(await this.readAll(startedAt));
        await this.clock.sleep(PAUSE_MS);
      }
    } finally {
      this.running = false;
    }
  }

  private async readAll(startedAt: number): Promise<Read> {
    try {
      return { kind: "values", startedAt, values: await this.store.readAll() };
    } catch {
      return { kind: "failed", startedAt };
    }
  }
}

/**
 * The secrets of a session's part that count now, for the proxy, for the
 * session's shell and for `klyro worker secrets`. The environment of the file
 * holds until the session's next start: another one by now gives nothing.
 * One without a variable or a host, such as a secret only broker commands use,
 * has nothing a request or a shell could take, so it is left out.
 * Throws what the read of the environments throws, and never opens the secret store.
 */
export async function countingSecrets(part: EgressFileSecrets, environments: EgressSecretSources["environments"]): Promise<readonly EnvironmentSecret[]> {
  const now = await environments.forTicket(parseTicketRef(part.track), part.repo);
  if (now.kind !== "environment" || now.name !== part.environment) return [];
  return now.secrets.filter(({ secret, variable, hosts }) => part.names.includes(secret) && variable !== "" && hosts.length > 0);
}

/** What an instance asks for its session's secrets. */
export function sessionSecrets(part: EgressFileSecrets, environments: EgressSecretSources["environments"], reader: SharedStoreReader): Pick<EgressSecrets, "names" | "current" | "value"> {
  return {
    names: part.names,
    current: async () => {
      try {
        return await countingSecrets(part, environments);
      } catch {
        throw new EgressSourceError("ENVIRONMENTS_UNREADABLE");
      }
    },
    value: (name) => reader.value(name),
  };
}
