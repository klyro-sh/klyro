import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, request, type RequestOptions } from "node:http";
import { connect, createServer as createHttp2Server, type ServerHttp2Stream, type SecureClientSessionOptions } from "node:http2";
import { type Duplex, duplexPair, type Readable } from "node:stream";
import { pushSender } from "../src/context.js";
import { hashToken } from "../src/identity/common.js";
import { IdentityStore } from "../src/identity/store.js";
import type { AppleCredential, GoogleCredential, PushCredentials, Stored } from "../src/push/credentials.js";
import type { PhoneAddress, PushPhone } from "../src/push/phones.js";
import type { Push } from "../src/push/send.js";
import type { PushNetwork } from "../src/push/transport.js";
import { APP_ORIGIN, APP_RESOURCE, appClient } from "./app-keys.js";
import { FakeClock, tempPaths } from "./helpers.js";

/** One request a fake server got. */
export interface Seen {
  readonly host: string;
  readonly method: string | undefined;
  readonly path: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}
/** What a fake server does with a request: `hang` never answers, `cut` breaks the connection in the middle of its answer, `endless` never ends it. */
export type Act = { readonly status: number; readonly body?: string; readonly headers?: Record<string, string> } | "hang" | "cut" | "endless";
type Handler = (request: Seen) => Act | Promise<Act>;

export const APPLE_HOST = "api.push.apple.com";
export const SANDBOX_HOST = "api.sandbox.push.apple.com";
export const FCM_HOST = "fcm.googleapis.com";
export const TOKEN_HOST = "oauth2.googleapis.com";
export const okToken = (name = "fake-access-token", expires_in: unknown = 3600): Act => ({ status: 200, body: JSON.stringify({ access_token: name, expires_in }) });

/** The options of a connection: host, TLS and agent. */
type Asked = Pick<SecureClientSessionOptions & RequestOptions, "rejectUnauthorized" | "servername" | "agent">;

/** Apple's and Google's servers in memory, without a port, and the timers of the requests to them. */
export class FakeServices {
  readonly seen: Seen[] = [];
  readonly asked: { readonly host: string; readonly options: Asked }[] = [];
  readonly timers = new Map<object, { readonly ms: number; readonly fn: () => void }>();
  open = 0;
  /** Hosts that refuse the connection. */
  readonly refusing = new Set<string>();
  /** What answers a host's next requests; without one, all is well. */
  readonly next = new Map<string, Handler[]>();

  answer(host: string, ...acts: (Act | Handler)[]): void {
    this.next.set(host, [...(this.next.get(host) ?? []), ...acts.map((act) => (typeof act === "function" ? act : () => act))]);
  }
  to = (host: string): Seen[] => this.seen.filter((s) => s.host === host);
  /** The time of every request under way is over. */
  expire(): void {
    for (const { fn } of [...this.timers.values()]) fn();
  }

  readonly network: PushNetwork = {
    http2: (authority, options) => {
      const host = new URL(authority).host;
      this.asked.push({ host, options });
      return connect(authority, { ...options, createConnection: () => this.dial(host, true) });
    },
    https: (options) => {
      const host = String(options.host);
      this.asked.push({ host, options });
      const { agent: _own, ...rest } = options;
      return request({ ...rest, createConnection: () => this.dial(host, false) });
    },
    after: (ms, fn) => {
      const timer = {};
      this.timers.set(timer, { ms, fn });
      return () => void this.timers.delete(timer);
    },
  };

  private dial(host: string, http2: boolean): Duplex {
    const [client, server] = duplexPair();
    if (this.refusing.has(host)) {
      setImmediate(() => client.destroy(new Error(`connect ECONNREFUSED fake-address of ${host}`)));
      return client;
    }
    this.open += 1;
    client.once("close", () => {
      this.open -= 1;
      // As TCP would: a pair in memory does not tell the other side.
      server.destroy();
    });
    server.on("error", () => {});
    const handle = async (stream: Readable, seen: Omit<Seen, "host" | "body">, head: (status: number, headers: Record<string, string>) => void) => {
      stream.on("error", () => {});
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      const got = { host, ...seen, body: Buffer.concat(chunks).toString() };
      this.seen.push(got);
      const act = await (this.next.get(host)?.shift() ?? (() => (host === TOKEN_HOST ? okToken() : { status: 200 })))(got);
      return { act, head };
    };
    const reply = async (act: Act, head: (status: number, headers: Record<string, string>) => void, out: Duplex, breakOff: () => void) => {
      if (act === "hang") return;
      if (act === "cut") {
        head(200, {});
        out.write("{");
        setImmediate(breakOff);
      } else if (act === "endless") {
        head(503, {});
        // Twice what Klyro reads, and no end after it.
        for (let i = 0; i < 8; i += 1) out.write(Buffer.alloc(16 * 1024, "x"));
      } else {
        head(act.status, act.headers ?? {});
        out.end(act.body ?? "");
      }
    };
    if (http2) {
      const service = createHttp2Server();
      service.on("sessionError", () => {});
      service.on("stream", (stream: ServerHttp2Stream, headers) => {
        void handle(stream, { method: headers[":method"], path: headers[":path"], headers }, (status, extra) => stream.respond({ ":status": status, ...extra })).then(
          ({ act, head }) => (stream.destroyed ? undefined : reply(act, head, stream, () => stream.session?.destroy())),
          () => {},
        );
      });
      service.emit("connection", server);
    } else {
      const service = createServer((req, res) => {
        res.on("error", () => {});
        void handle(req, { method: req.method, path: req.url, headers: req.headers }, (status, extra) => void res.writeHead(status, extra)).then(
          ({ act, head }) => reply(act, head, res as unknown as Duplex, () => client.destroy()),
          () => {},
        );
      });
      service.emit("connection", server);
    }
    return client;
  }
}

export const appleKeys = () => generateKeyPairSync("ec", { namedCurve: "P-256" });
// Made once: an RSA key takes a while.
export const APPLE_KEYS = appleKeys();
export const RSA_KEYS = generateKeyPairSync("rsa", { modulusLength: 2048 });
const set = <T,>(credential: T): Stored<T> => ({ state: "set", ...credential });
export const appleKey = (key: KeyObject = APPLE_KEYS.privateKey, change: Partial<AppleCredential> = {}): Stored<AppleCredential> =>
  set({ keyId: "ABCDE12345", teamId: "TEAM123456", topic: "sh.klyro.app", key, ...change });
export const googleKey = (change: Partial<GoogleCredential> = {}): Stored<GoogleCredential> =>
  set({ projectId: "example-app", clientEmail: "push@example-app.iam.gserviceaccount.com", privateKeyId: "0a1b2c", key: RSA_KEYS.privateKey, ...change });

export const IOS = (environment: "production" | "sandbox" = "production", pair = "ab"): PhoneAddress => ({ platform: "ios", token: pair.repeat(32), environment });
export const ANDROID = (name = "one"): PhoneAddress => ({ platform: "android", token: `fake-test-token:${name}` });
export const PUSH: Push = { title: "Klyro wants you", id: "d-1", maxWaitMs: 0 };
const LONG = 30 * 24 * 60 * 60_000;

/** Signed-in apps with their phones, the services, and a sender. */
export async function pushWorld() {
  const paths = await tempPaths();
  const clock = new FakeClock();
  const services = new FakeServices();
  await mkdir(paths.configDir, { recursive: true });
  const signIn = (value: boolean) => writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC", identity: { signIn: value } }));
  await signIn(true);
  const identity = new IdentityStore(paths.stateDir, clock);
  let families = 0;
  const signsIn = async (client: string) => {
    const name = `fake-family-${++families}`.padEnd(43, "x");
    await identity.clients.startFamily(client, APP_ORIGIN, { family: name, resource: APP_RESOURCE, scopes: ["read"] });
    return { client, family: hashToken(name) };
  };
  const phone = async (address: PhoneAddress): Promise<PushPhone> => {
    const owner = await signsIn((await appClient(identity, "key")).id);
    if (!(await identity.phones.register(owner, address))) throw new Error("not registered");
    return { ...owner, ...address, registeredAt: new Date(clock.now()).toISOString() };
  };
  const reports: string[] = [];
  const keys: { reads: number; now: PushCredentials } = { reads: 0, now: { apple: { production: appleKey(), sandbox: appleKey() }, google: googleKey() } };
  const make = () =>
    pushSender(
      { paths, clock, pushNetwork: services.network },
      { credentials: async () => ((keys.reads += 1), keys.now), report: (line) => void reports.push(line) },
    );
  const sender = make();
  const send = (to: PushPhone, change: Partial<Push> = {}) => sender.send(to, { ...PUSH, ...change });
  /** The same with time for every wait. */
  const sendAll = (to: PushPhone) => send(to, { maxWaitMs: LONG });
  const file = () => readFile(identity.phones.file, "utf8");
  return { paths, clock, services, identity, signIn, signsIn, phone, reports, keys, make, sender, send, sendAll, file };
}
export type PushWorld = Awaited<ReturnType<typeof pushWorld>>;

/** The parts of a JWT. */
export function jwtParts(text: string) {
  const [head = "", claims = "", signature = ""] = text.split(".");
  const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString()) as Record<string, unknown>;
  return { head: read(head), claims: read(claims), signed: Buffer.from(`${head}.${claims}`), signature: Buffer.from(signature, "base64url") };
}
