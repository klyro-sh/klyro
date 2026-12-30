/**
 * Doctor's `secret store` and `egress proxy` checks (klyro-sh/klyro#1200).
 * Nothing here opens a keychain, starts a program or uses a port; what needs a
 * port is in doctor-store-port.test.ts.
 */
import { mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import "reflect-metadata";
import { AsnConvert } from "@peculiar/asn1-schema";
import { GeneralName, GeneralSubtree, GeneralSubtrees, id_ce_nameConstraints, NameConstraints } from "@peculiar/asn1-x509";
import { BasicConstraintsExtension, Extension, X509CertificateGenerator } from "@peculiar/x509";
import { describe, expect, it } from "vitest";
import { DAY } from "../src/clock.js";
import { runDoctor } from "../src/doctor.js";
import { checkEgressProxy, checkSecretStore, type ProxyCheckDeps } from "../src/doctor-store.js";
import { createEgressAuthority } from "../src/egress/authority.js";
import { AuthorityFiles, authorityRoot } from "../src/egress/authority-files.js";
import { egressFile, type EgressFileSystem } from "../src/egress/session-file.js";
import { Refusal } from "../src/refusal.js";
import { content, failingOpenOf, part, put, tokenOf } from "./egress-serve-fakes.js";
import { closedSecretStore, FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, fakeGraphQlFetch, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { stripComments } from "./strip-comments.js";

const NOT_CHECKED = { status: "ok", detail: "not checked in a Klyro session" };
const VALUE = "MARKER-value-5150";
const LATE = { status: "fail", detail: "the secret store did not answer in 30 seconds; the keychain may wait for you to unlock it, or another Klyro command uses the store" };

/** Time limits that end only when the test says so. */
function fakeTimers() {
  const timers: { readonly ms: number; readonly end: () => void; cancelled: boolean }[] = [];
  const after = (ms: number, end: () => void) => {
    const timer = { ms, end, cancelled: false };
    timers.push(timer);
    return () => void (timer.cancelled = true);
  };
  return { timers, after };
}

/** Lets what is ready to run do so. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A store with one value whose `readAll` answers when the test says so. */
class SlowStore extends FakeSecretStore {
  readonly waiting: { readonly resolve: (values: ReadonlyMap<string, string>) => void; readonly reject: (error: Error) => void }[] = [];
  constructor() {
    super();
    this.data.values.set("openai", VALUE);
  }
  override readAll(): Promise<ReadonlyMap<string, string>> {
    return new Promise((resolve, reject) => void this.waiting.push({ resolve, reject }));
  }
}

describe("secret store", () => {
  const check = async (store: FakeSecretStore) => checkSecretStore({ env: {}, store, configDir: await tempDir() });

  it("decrypts nothing without a stored name", async () => {
    const store = new SlowStore();
    store.data.values.clear();
    expect(await check(store)).toEqual({ status: "ok", detail: "no secret is stored" });
    expect(store.waiting).toEqual([]);
  });

  it("counts the secrets it opened, and shows none", async () => {
    const store = new FakeSecretStore();
    store.data.values.set("openai", VALUE).set("sentry", `${VALUE}-2`);
    expect(await check(store)).toEqual({ status: "ok", detail: "2 secrets stored, and the key in the keychain opens them" });
  });

  it("shows a refusal's own words, of the names and of the values", async () => {
    const store = new FakeSecretStore();
    store.data.values.set("openai", VALUE);
    store.data.failure = "MARKER of a program";
    expect(await check(store)).toEqual({ status: "fail", detail: "what is behind the secret store failed; nothing was changed" });
    store.data.listFailure = "MARKER of a program";
    expect(await check(store)).toEqual({ status: "fail", detail: "the secret store could not be listed" });
  });

  it("shows nothing of any other error", async () => {
    const store = new SlowStore();
    const failed = check(store);
    await expect.poll(() => store.waiting.length).toBe(1);
    store.waiting[0]!.reject(new Error(`MARKER ${VALUE}`));
    expect(await failed).toEqual({ status: "fail", detail: "the secret store could not be read" });
    store.list = async () => Promise.reject(new Error("MARKER"));
    expect(await check(store)).toEqual({ status: "fail", detail: "the secret store could not be read" });
  });

  it("reads once for two runs while the store does not answer, and each ends after its own 30 seconds", async () => {
    const { timers, after } = fakeTimers();
    const [store, other] = [new SlowStore(), new SlowStore()];
    const [configDir, otherDir] = [await tempDir(), await tempDir()];
    const reads = new Map<string, Promise<number>>();
    const run = () => checkSecretStore({ env: {}, store, configDir, after, reads });

    const first = run();
    await settle();
    const second = run();
    await settle();
    expect(timers.map(({ ms }) => ms)).toEqual([30_000, 30_000]);
    let secondEnded = false;
    void second.then(() => (secondEnded = true));
    timers[0]!.end();
    expect(await first).toEqual(LATE);
    await settle();
    expect(secondEnded).toBe(false);
    timers[1]!.end();
    expect(await second).toEqual(LATE);
    expect(store.waiting).toHaveLength(1);

    // Another config folder has a store of its own.
    const elsewhere = checkSecretStore({ env: {}, store: other, configDir: otherDir, after, reads });
    await settle();
    expect(other.waiting).toHaveLength(1);
    other.waiting[0]!.resolve(new Map([["openai", VALUE]]));
    expect((await elsewhere).status).toBe("ok");

    // A run that joins gets the answer too; the next one reads again, also after a failure.
    const joined = run();
    await settle();
    store.waiting[0]!.reject(new Refusal("said by the store"));
    expect(await joined).toEqual({ status: "fail", detail: "said by the store" });
    expect(timers.at(-1)!.cancelled).toBe(true);
    const next = run();
    await settle();
    expect(store.waiting).toHaveLength(2);
    store.waiting[1]!.resolve(new Map([["openai", VALUE]]));
    expect(await next).toEqual({ status: "ok", detail: "1 secret stored, and the key in the keychain opens it" });
    void run();
    await settle();
    expect(store.waiting).toHaveLength(3);
    store.waiting[2]!.resolve(new Map());
    await settle();
    expect(reads.size, "a read that ended is forgotten").toBe(0);
  });

  it("shares a read between runs as doctor starts them, which pass no reads of their own", async () => {
    const store = new SlowStore();
    const configDir = await tempDir();
    const runs = [checkSecretStore({ env: {}, store, configDir }), checkSecretStore({ env: {}, store, configDir })];
    await settle();
    expect(store.waiting).toHaveLength(1);
    store.waiting[0]!.resolve(new Map([["openai", VALUE]]));
    expect((await Promise.all(runs)).map(({ status }) => status)).toEqual(["ok", "ok"]);
  });
});

const HOSTS = ["api.example.com", "example.org", "*.example.org"];
const LOGS = "/klyro-test/logs";
const PORT = 26_001;
const SECOND_LOOK = 3_000;

const certificateIs = (word: string, session = "a") => `the certificate of ${session} is ${word}; stop the session and start its ticket again`;
const noAnswer = (session: string) => `the proxy does not answer for ${session}, so its commands have no network; run klyro install, and see ${LOGS}/egress.out.log`;

/** Runs `then` at the start of the wait before the second look. */
class LookClock extends FakeClock {
  then: () => Promise<unknown> = async () => {};
  override async sleep(ms: number): Promise<void> {
    if (ms === SECOND_LOOK) await this.then();
    await super.sleep(ms);
  }
  get looksAgain(): number {
    return this.sleeps.filter((ms) => ms === SECOND_LOOK).length;
  }
}

async function world(own: Partial<ProxyCheckDeps> = {}) {
  const stateDir = await tempDir();
  const clock = new LookClock();
  const certificates = new AuthorityFiles(stateDir, () => {}, () => []);
  /** The ports nobody answers on. */
  const silent = new Set<number>();
  const asked: number[] = [];
  const answers = async (port: number) => {
    asked.push(port);
    return !silent.has(port);
  };
  return {
    stateDir,
    clock,
    silent,
    asked,
    certificates,
    /** Writes a session's egress file; with `secrets` it names an environment. */
    session: (name: string, port: number, secrets?: Parameters<typeof part>[0]) => put(stateDir, name, content(name, port, secrets === undefined ? {} : { secrets: part({ hosts: HOSTS, ...secrets }) })),
    certify: async (name: string, hosts: readonly string[] = HOSTS) => certificates.write(name, (await createEgressAuthority({ hosts, clock })).certificate),
    caFile: (name: string) => join(authorityRoot(stateDir), name, "ca.pem"),
    check: (more: Partial<ProxyCheckDeps> = {}) => checkEgressProxy({ env: {}, stateDir, logsDir: LOGS, egressProxy: true, clock, answers, ...own, ...more }),
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** A session `a` with secrets and a right certificate. */
async function certified(own?: Partial<ProxyCheckDeps>): Promise<World> {
  const w = await world(own);
  await w.session("a", PORT, {});
  await w.certify("a");
  return w;
}

describe("egress proxy", () => {
  it("says whether it is on when no session uses it", async () => {
    const w = await world();
    expect(await w.check()).toEqual({ status: "ok", detail: "on; no session uses it now" });
    expect(await w.check({ egressProxy: false })).toEqual({ status: "ok", detail: "off (sessions.network.egressProxy)" });
    await mkdir(join(w.stateDir, "sessions", "a"), { recursive: true });
    expect(await w.check()).toEqual({ status: "ok", detail: "on; no session uses it now" });
  });

  it("counts the sessions it answers for, also while it is off", async () => {
    const w = await certified();
    await w.session("b", PORT + 1);
    expect(await w.check()).toEqual({ status: "ok", detail: "on; answers for 2 sessions" });
    expect(await w.check({ egressProxy: false })).toEqual({ status: "ok", detail: "off for new workers; answers for 2 sessions" });
    expect(w.asked.sort()).toEqual([PORT, PORT, PORT + 1, PORT + 1]);
    expect(w.clock.sleeps, "all is right, so nothing waits").toEqual([]);
  });

  it("names a session with a bad file and why, and asks no port for it", async () => {
    const w = await world();
    await put(w.stateDir, "a", "MARKER, no JSON");
    expect(await w.check()).toEqual({ status: "warn", detail: "the egress file of a is bad (not-json)" });
    expect(w.asked).toEqual([]);
  });

  it("fails for a session whose port does not answer, and still looks at its certificate", async () => {
    const w = await certified();
    w.silent.add(PORT);
    expect(await w.check()).toEqual({ status: "fail", detail: noAnswer("a") });
    await rm(w.caFile("a"));
    expect(await w.check()).toEqual({ status: "fail", detail: `${noAnswer("a")}; ${certificateIs("missing")}` });
  });

  it("does not show a session's token, port or hosts, or a secret's name", async () => {
    const w = await world();
    await w.session("a", PORT, { names: ["marker-name"], hosts: ["marker.example.com"] });
    w.silent.add(PORT);
    const { detail } = await w.check();
    expect(detail).toContain(certificateIs("missing"));
    for (const text of [tokenOf("a"), String(PORT), "marker-name", "example.com", "prod"]) expect(detail).not.toContain(text);
  });

  it("fails when the sessions cannot be listed, without the error's text", async () => {
    const w = await world();
    await writeFile(join(w.stateDir, "sessions"), "in the folder's place");
    expect(await w.check()).toEqual({ status: "fail", detail: "the sessions could not be listed" });
  });

  it("warns for a session whose file the machine cannot open, and checks the others", async () => {
    const w = await world({ files: failingOpenOf("a", "EMFILE") });
    await w.session("a", PORT);
    await w.session("b", PORT + 1);
    w.silent.add(PORT + 1);
    expect(await w.check()).toEqual({ status: "fail", detail: `${noAnswer("b")}; a could not be checked` });
    w.silent.clear();
    expect(await w.check()).toEqual({ status: "warn", detail: "a could not be checked" });
  });

  it("warns when the machine cannot open the file at the second look", async () => {
    const w = await certified();
    await rm(w.caFile("a"));
    const real = failingOpenOf("nobody", "EMFILE");
    let opened = 0;
    const files: EgressFileSystem = { ...real, open: (...args) => (++opened > 1 ? failingOpenOf("a", "EMFILE") : real).open(...args) };
    expect(await w.check({ files })).toEqual({ status: "warn", detail: "a could not be checked" });
  });

  it("names five findings, those that fail first, and counts the rest", async () => {
    const w = await world();
    for (const name of ["a", "b", "c", "d", "e", "f"]) await put(w.stateDir, name, "{}");
    await w.session("g", PORT);
    w.silent.add(PORT);
    const bad = (name: string) => `the egress file of ${name} is bad (version)`;
    expect(await w.check()).toEqual({ status: "fail", detail: `${[noAnswer("g"), ...["a", "b", "c", "d"].map(bad)].join("; ")}; and 2 more` });
  });
});

interface Limits {
  readonly ca?: boolean;
  readonly critical?: boolean;
  readonly hosts?: readonly string[];
  readonly addresses?: readonly string[];
  readonly constraints?: boolean;
}

/** A certificate like that of an egress authority, but for what the test changes. */
async function certificateWith({ ca = true, critical = true, hosts = ["api.example.com", "example.org"], addresses = ["0.0.0.0/0", "::/0"], constraints = true }: Limits, now: number): Promise<string> {
  const subtrees = (names: GeneralName[]) => new GeneralSubtrees(names.map((base) => new GeneralSubtree({ base })));
  const limits = new NameConstraints({
    ...(hosts.length > 0 ? { permittedSubtrees: subtrees(hosts.map((dNSName) => new GeneralName({ dNSName }))) } : {}),
    ...(addresses.length > 0 ? { excludedSubtrees: subtrees(addresses.map((iPAddress) => new GeneralName({ iPAddress }))) } : {}),
  });
  const made = await X509CertificateGenerator.createSelfSigned({
    name: "CN=fixture",
    keys: await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]),
    signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
    notBefore: new Date(now - DAY),
    notAfter: new Date(now + 2 * DAY),
    extensions: [new BasicConstraintsExtension(ca, undefined, true), ...(constraints ? [new Extension(id_ce_nameConstraints, critical, AsnConvert.serialize(limits))] : [])],
  });
  return made.toString("pem");
}

describe("the certificate of a session with secrets", () => {
  const moveAndLink = async (path: string) => {
    await rename(path, `${path}-moved`);
    await symlink(`${path}-moved`, path);
  };
  const cases: readonly [what: string, word: string, change: (w: World) => Promise<unknown>][] = [
    ["is not there", "missing", (w) => rm(w.caFile("a"))],
    ["has no folder", "missing", (w) => rm(authorityRoot(w.stateDir), { recursive: true })],
    ["is a link", "not readable", (w) => moveAndLink(w.caFile("a"))],
    ["is in a folder that is a link", "not readable", (w) => moveAndLink(dirname(w.caFile("a")))],
    ["is below a folder of them all that is a link", "not readable", (w) => moveAndLink(authorityRoot(w.stateDir))],
    ["is a folder", "not readable", (w) => rm(w.caFile("a")).then(() => mkdir(w.caFile("a")))],
    ["is over 64 KiB", "not readable", async (w) => writeFile(w.caFile("a"), (await readFile(w.caFile("a"), "utf8")).padEnd(64 * 1024 + 1, "\n"))],
    ["is another text", "not readable", (w) => writeFile(w.caFile("a"), "MARKER, no certificate")],
    ["does not parse", "not readable", (w) => writeFile(w.caFile("a"), "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n")],
    ["has expired", "expired", async (w) => w.clock.advance(366 * DAY)],
    ["has less than a day left", "expired", async (w) => w.clock.advance(364 * DAY + 1)],
    ["is not valid yet", "expired", async (w) => w.clock.advance(-DAY)],
  ];
  it.each(cases)("that %s is %s", async (_, word, change) => {
    const w = await certified();
    expect((await w.check()).status, "right before the change").toBe("ok");
    await change(w);
    expect(await w.check()).toEqual({ status: "warn", detail: certificateIs(word) });
  });

  it("is right to its last day", async () => {
    const w = await certified();
    w.clock.advance(364 * DAY);
    expect((await w.check()).status).toBe("ok");
  });

  it.each<[what: string, limits: Limits, right?: boolean]>([
    ["the session's hosts", {}, true],
    ["no authority", { ca: false }],
    ["no constraints", { constraints: false }],
    ["constraints that are not critical", { critical: false }],
    ["other hosts", { hosts: ["api.example.net", "example.net"] }],
    ["one host more", { hosts: ["api.example.com", "example.org", "evil.test"] }],
    ["one host less", { hosts: ["api.example.com"] }],
    ["no permitted hosts", { hosts: [] }],
    ["no excluded addresses", { addresses: [] }],
    ["only the IPv4 addresses excluded", { addresses: ["0.0.0.0/0"] }],
    ["a part of the addresses excluded", { addresses: ["10.0.0.0/8", "::/0"] }],
  ])("with %s", async (_, limits, right = false) => {
    const w = await certified();
    await writeFile(w.caFile("a"), await certificateWith(limits, w.clock.now()));
    expect(await w.check()).toEqual(right ? { status: "ok", detail: "on; answers for 1 session" } : { status: "warn", detail: certificateIs("not limited to its hosts") });
  });

  it("is wrong when the file has a second one without limits", async () => {
    const w = await certified();
    await writeFile(w.caFile("a"), `${await readFile(w.caFile("a"), "utf8")}${await certificateWith({ constraints: false }, w.clock.now())}\n`);
    expect(await w.check()).toEqual({ status: "warn", detail: certificateIs("not limited to its hosts") });
  });
});

describe("the second look", () => {
  it("takes the certificate that the proxy made meanwhile for a session's new hosts", async () => {
    const w = await certified();
    await w.session("a", PORT, { hosts: ["new.example.com"] });
    w.clock.then = () => w.certify("a", ["new.example.com"]);
    expect(await w.check()).toEqual({ status: "ok", detail: "on; answers for 1 session" });
    expect(w.clock.sleeps).toEqual([SECOND_LOOK]);
  });

  it("reads the egress file again too", async () => {
    const w = await certified();
    await w.certify("a", ["new.example.com"]);
    w.clock.then = () => w.session("a", PORT, { hosts: ["new.example.com"] });
    expect((await w.check()).status).toBe("ok");
  });

  it("is one wait for two sessions, and keeps what is still wrong", async () => {
    const w = await certified();
    await w.session("b", PORT + 1, {});
    await rm(w.caFile("a"));
    expect(await w.check()).toEqual({ status: "warn", detail: `${certificateIs("missing")}; ${certificateIs("missing", "b")}` });
    expect(w.clock.looksAgain).toBe(1);
  });

  it.each<[what: string, change: (w: World) => Promise<unknown>, detail?: string]>([
    ["was stopped", (w) => rm(egressFile(w.stateDir, "a")), "on; no session uses it now"],
    ["has another port", (w) => w.session("a", PORT + 5, {})],
    ["has another environment", (w) => w.session("a", PORT, { environment: "other" })],
    ["has no environment now", (w) => w.session("a", PORT)],
  ])("finds nothing for a session that %s, and does not count it", async (_, change, detail = "on; answers for 0 sessions") => {
    const w = await certified();
    await rm(w.caFile("a"));
    w.silent.add(PORT);
    w.clock.then = () => change(w);
    expect(await w.check()).toEqual({ status: "ok", detail });
  });

  it("finds nothing for a session whose bad file is good by then", async () => {
    const w = await certified();
    await rm(w.caFile("a"));
    await put(w.stateDir, "b", "{}");
    w.clock.then = () => Promise.all([w.certify("a"), w.session("b", PORT + 1)]);
    expect(await w.check()).toEqual({ status: "ok", detail: "on; answers for 1 session" });
  });

  it("finds nothing for a session that was stopped while its port was asked", async () => {
    const w = await world();
    await w.session("a", PORT);
    const answers = async () => rm(egressFile(w.stateDir, "a"), { force: true }).then(() => false);
    expect(await w.check({ answers })).toEqual({ status: "ok", detail: "on; no session uses it now" });
    expect(w.clock.looksAgain, "no certificate is wrong").toBe(0);
  });
});

it.each([{ KLYRO_ROLE: "worker" }, { KLYRO_SESSION: "klyro-worker-x" }])("checks nothing in a session: %o", async (env) => {
  const { store, opened } = closedSecretStore();
  expect(await checkSecretStore({ env, store, configDir: await tempDir() })).toEqual(NOT_CHECKED);
  expect(opened).toEqual([]);
  const w = await certified();
  await rm(w.caFile("a"));
  const asked = (): never => expect.fail("a file was asked for");
  expect(await w.check({ env, files: { open: asked, uid: asked } })).toEqual(NOT_CHECKED);
  expect(w.asked).toEqual([]);
  expect(w.clock.sleeps).toEqual([]);
});

it("klyro doctor runs both on what is on the machine", async () => {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  const store = new FakeSecretStore();
  store.data.values.set("openai", VALUE);
  const doctor = async (config: unknown) => {
    await writeFile(paths.configFile, JSON.stringify(config));
    const checks = await runDoctor({
      env: { GITHUB_TOKEN: "test-token" },
      paths,
      home: dirname(paths.configDir),
      run: fakeRunner(() => undefined).run,
      platform: "darwin",
      nodeVersion: "v26.13.1",
      clock: new FakeClock(),
      secretStore: store,
      github: { fetch: fakeGraphQlFetch({ body: { data: { viewer: { login: "octo" }, rateLimit: { remaining: 4900, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } } } }).fetch, throttle: false },
      keyExchange: async () => ({ protocol: "TLSv1.3", group: "X25519MLKEM768" }),
    });
    expect(JSON.stringify(checks)).not.toContain(VALUE);
    return checks.filter(({ name }) => name === "secret store" || name === "egress proxy");
  };
  const opens = { name: "secret store", status: "ok", detail: "1 secret stored, and the key in the keychain opens it" };
  expect(await doctor({})).toEqual([opens, { name: "egress proxy", status: "ok", detail: "off (sessions.network.egressProxy)" }]);
  await put(paths.stateDir, "a", "{}");
  expect(await doctor({ sessions: { network: { egressProxy: true } } })).toEqual([opens, { name: "egress proxy", status: "warn", detail: "the egress file of a is bad (version)" }]);
});

it("the lines of a session's shell load no certificate library: authority-files.ts does not import authority.ts", async () => {
  const text = stripComments(await readFile(join(import.meta.dirname, "../src/egress/authority-files.ts"), "utf8"));
  expect(text).toContain('from "./session-file.js"');
  expect(text).not.toMatch(/["'][^"']*\/authority\.js["']/);
});
