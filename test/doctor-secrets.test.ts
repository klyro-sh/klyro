/**
 * Doctor's `environments` check: the workers that get no secrets, and what is
 * wrong with a bound environment (klyro-sh/klyro#334). Entries are signed by a
 * test passkey; nothing here opens a keychain, starts a program or uses a port.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type KlyroConfig, parseConfig } from "../src/config.js";
import {
  environmentBindingChallenge,
  environmentCommandChallenge,
  type EnvironmentCommandContent,
  environmentSecretChallenge,
  type EnvironmentSecretContent,
  ownerKeyFile,
  type OwnerSignature,
  passkeyFile,
  PasskeyStore,
} from "../src/decisions/passkey.js";
import { runDoctor } from "../src/doctor.js";
import { checkSecrets, type SecretsCheckDeps } from "../src/doctor-secrets.js";
import { readEgressFile } from "../src/egress/session-file.js";
import { EnvironmentStore } from "../src/environments/store.js";
import { parseTicketRef } from "../src/refs.js";
import { type KnownRuntime, resolveRuntime } from "../src/runtimes/index.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import type { SandboxSupport } from "../src/sessions/sandbox.js";
import { SessionService } from "../src/sessions/service.js";
import type { NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import type { CheckFix } from "../src/web/shared-admin.js";
import { FakeEnvironments } from "./egress-serve-fakes.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, fakeGraphQlFetch, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const AT = "2026-12-10T12:00:00.000Z";
const NONCE = Buffer.from("0123456789abcdef");
const MARKER = "MARKER-5150";
const HOST = "api.example.com";
const HEADER = "X-Fixture-Header";
const OUTSIDER = "klyro-worker-outsider";
const SIGN_AGAIN = "correct or sign it again on the Environments page";

const link = (key: string): CheckFix => ({ kind: "page", page: "/settings", setting: key, label: `link to ${key}`, command: `klyro config explain ${key}` });
const storeFix = (name: string) => ({ kind: "command", command: `klyro secret set ${name}`, why: "stores the secret's value; only you may do that, in a terminal outside Klyro sessions" });

interface Settings {
  readonly proxy?: boolean;
  readonly runtime?: "claude-code" | "cx";
  readonly sandbox?: boolean;
  readonly whenUnavailable?: "refuse" | "guard-only";
  readonly allow?: readonly string[];
}
const configOf = ({ proxy = true, runtime = "claude-code", sandbox = true, whenUnavailable = "guard-only", allow = [HOST] }: Settings = {}): KlyroConfig =>
  parseConfig({
    runtimes: { cx: { kind: "codex" } },
    sessions: { worker: { runtime, allowPreviewRuntime: true }, sandbox: { enabled: sandbox, whenUnavailable }, network: { allow, egressProxy: proxy } },
  });
/** A runtime as the config names it, without what Codex asks the machine before a start. */
const runtimeIn = (config: KlyroConfig, id: string): KnownRuntime => {
  const { prepareSession: _none, ...runtime } = resolveRuntime(config, id);
  return runtime;
};
const support = (ok: boolean): SandboxSupport => ({ ok, detail: "said by the test" });

/** A store of which only the names may be read. */
class NamesOnly extends FakeSecretStore {
  private refuse(): never {
    return expect.fail("more than the names of the secret store was asked for");
  }
  override read = async () => this.refuse();
  override readAll = async () => this.refuse();
  override write = async () => this.refuse();
  override delete = async () => this.refuse();
  override rotateKey = async () => this.refuse();
}

/** The Mac's passkey, an empty environments file and one registered track, `Acme/App#1`. */
async function world() {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  const mac = new SoftAuthenticator();
  const passkeys = new PasskeyStore(passkeyFile(paths.stateDir), ownerKeyFile(paths.stateDir));
  await passkeys.save({ id: mac.id, publicKey: mac.publicKey, counter: 0, transports: ["internal"], registeredAt: AT });
  const environments = new EnvironmentStore({ configDir: paths.configDir, passkeys: new PasskeyStore(passkeyFile(paths.stateDir)), clock: new FakeClock() });
  const signed = (challenge: Uint8Array): OwnerSignature => ({
    credentialId: mac.id,
    nonce: NONCE.toString("base64url"),
    assertion: mac.sign({ challenge: Buffer.from(challenge).toString("base64url") }) as unknown as Record<string, unknown>,
  });
  const store = new NamesOnly();
  const live: TmuxSession[] = [];
  const tracks = new TrackRegistry(join(paths.configDir, "tracks.json"));
  await tracks.add(parseTicketRef("Acme/App#1"), new Date(AT));

  /** Signs and stores an entry, and its value unless told not to. */
  const secret = async (environment: string, name: string, own: Partial<EnvironmentSecretContent> = {}, value = true) => {
    const content = { environment, secret: name, hosts: [HOST], wildcard: false, header: HEADER, prefix: "", variable: `${name.toUpperCase().replaceAll("-", "_")}_VAR`, at: AT, ...own };
    await environments.putSecret(content, signed(environmentSecretChallenge(NONCE, content)), await environments.version());
    if (value) store.data.values.set(name, MARKER);
  };
  const broker = async (environment: string, command: string, using: string, value = true) => {
    const content: EnvironmentCommandContent = { environment, command, program: "/opt/fixture/report", args: [], variables: [{ variable: "DB_VAR", secret: using }], at: AT };
    await environments.putCommand(content, signed(environmentCommandChallenge(NONCE, content)), await environments.version());
    if (value) store.data.values.set(using, MARKER);
  };
  const bind = async (kind: "track" | "repo", target: string, environment: string) => {
    const content = { kind, target, environment, at: AT };
    await environments.bind(content, signed(environmentBindingChallenge(NONCE, content)), await environments.version());
  };
  /** Changes the file by hand. */
  const edit = async (change: (json: any) => void) => {
    const json = JSON.parse(await readFile(environments.file, "utf8"));
    change(json);
    await writeFile(environments.file, JSON.stringify(json));
  };
  const run = (settings: Settings = {}, { env = {}, ...own }: Partial<SecretsCheckDeps> = {}) =>
    checkSecrets(env, configOf(settings), (config) => ({
      environments,
      store,
      tracks,
      sessions: { stateDir: paths.stateDir, tmux: { list: async () => live }, registry: new SessionRegistry(join(paths.stateDir, "sessions.json")) },
      runtimeOf: (id) => runtimeIn(config, id),
      readiness: async () => support(true),
      settingLink: link,
      ...own,
    }));
  return { paths, environments, store, live, tracks, secret, broker, bind, edit, run };
}
const nothingBuilt = () => expect.fail("something was built for a check that reads nothing");
type World = Awaited<ReturnType<typeof world>>;

/** `prod` with one secret, bound to the track and to a repo. */
async function bound(): Promise<World> {
  const w = await world();
  await w.environments.create("prod");
  await w.secret("prod", "openai");
  await w.bind("track", "acme/app#1", "prod");
  await w.bind("repo", "acme/lib", "prod");
  return w;
}

/** `tools` with one broker command and no entry, bound to a repo. */
async function brokerAlone(w: World): Promise<void> {
  await w.environments.create("tools");
  await w.broker("tools", "report", "db-user");
  await w.bind("repo", "acme/tools", "tools");
}

const outsiderRuns = (w: World) => void w.live.push({ name: OUTSIDER, alive: true, createdAt: "" });
const noSandbox = { readiness: async () => support(false) };
const relativeFolder = { env: { CLAUDE_CONFIG_DIR: "relative/folder" } };

/** Each cause: the settings, dependencies and running workers that make it, its text and its fixes. */
const CAUSES: ReadonlyArray<{ readonly what: string; readonly settings?: Settings; readonly own?: Partial<SecretsCheckDeps>; readonly outsider?: true; readonly text: string; readonly fixes?: readonly CheckFix[] }> = [
  { what: "the proxy is off", settings: { proxy: false }, text: "sessions.network.egressProxy is off", fixes: [link("sessions.network.egressProxy")] },
  { what: "the runtime cannot use the proxy", settings: { runtime: "cx" }, text: "Codex CLI cannot use Klyro's egress proxy" },
  { what: "the sandbox is off", settings: { sandbox: false }, text: "sessions.sandbox.enabled is off", fixes: [link("sessions.sandbox.enabled")] },
  { what: "the sandbox cannot run", own: noSandbox, text: "the sandbox cannot run here, and sessions.sandbox.whenUnavailable is guard-only; the sandbox check says why" },
  { what: "CLAUDE_CONFIG_DIR is relative", own: relativeFolder, text: "CLAUDE_CONFIG_DIR is a relative path" },
  { what: "a worker runs outside the proxy", outsider: true, text: `${OUTSIDER} runs, and its network does not go through Klyro's proxy; stop it, then start the others again` },
];

describe("workers that get no secrets", () => {
  it.each(CAUSES)("are named with the cause when $what", async ({ settings, own, outsider, text, fixes }) => {
    const w = await bound();
    if (outsider) outsiderRuns(w);
    expect(await w.run(settings, own)).toEqual({ status: "warn", detail: `workers of track acme/app#1, repo acme/lib get no secrets: ${text}`, ...(fixes !== undefined ? { fixes } : {}) });
    expect((fixes ?? []).map(({ kind }) => kind)).not.toContain("setting");
  });

  it("are named with the first cause alone when several hold", async () => {
    const w = await bound();
    outsiderRuns(w);
    const own = { ...noSandbox, ...relativeFolder };
    // Codex refuses to start a worker without its sandbox, so the causes after the second are tried on Claude Code.
    const steps: ReadonlyArray<readonly [Settings, Partial<SecretsCheckDeps>, number]> = [
      [{ proxy: false, sandbox: false }, own, 0],
      [{ proxy: false, runtime: "cx" }, relativeFolder, 0],
      [{ runtime: "cx" }, relativeFolder, 1],
      [{ sandbox: false }, own, 2],
      [{}, own, 3],
      [{}, relativeFolder, 4],
      [{}, {}, 5],
    ];
    for (const [settings, deps, cause] of steps) {
      expect((await w.run(settings, deps)).detail).toBe(`workers of track acme/app#1, repo acme/lib get no secrets: ${CAUSES[cause]!.text}`);
    }
  });

  it("are named with the first cause alone when all six hold", async () => {
    const w = await bound();
    outsiderRuns(w);
    // No runtime Klyro has lacks the proxy and still starts without a sandbox, so this one is made up.
    const claude = runtimeIn(configOf(), "claude-code");
    const { egressProxy: _none, ...security } = claude.security;
    const other = { ...claude, displayName: "Other", security } as KnownRuntime;
    const own = { ...noSandbox, ...relativeFolder, runtimeOf: () => other };
    expect((await w.run({ proxy: false, sandbox: false }, own)).detail).toBe(`workers of track acme/app#1, repo acme/lib get no secrets: ${CAUSES[0]!.text}`);
    expect((await w.run({ sandbox: false }, own)).detail).toBe("workers of track acme/app#1, repo acme/lib get no secrets: Other cannot use Klyro's egress proxy");
  });

  it("are named when it cannot be told whether a worker outside the proxy runs", async () => {
    const w = await bound();
    const sessions = { stateDir: w.paths.stateDir, tmux: { list: () => Promise.reject(new Error(MARKER)) }, registry: new SessionRegistry(join(w.paths.stateDir, "sessions.json")) };
    expect(await w.run({}, { sessions })).toEqual({ status: "warn", detail: "workers of track acme/app#1, repo acme/lib get no secrets: Klyro could not tell whether a worker outside its proxy runs" });
  });

  it("are named for an environment with a broker command alone by the first four causes, and not by the last two", async () => {
    const w = await world();
    await brokerAlone(w);
    for (const { settings, own, text } of CAUSES.slice(0, 4)) expect((await w.run(settings, own)).detail).toBe(`workers of repo acme/tools get no secrets: ${text}`);
    outsiderRuns(w);
    expect(await w.run({}, relativeFolder)).toMatchObject({ status: "ok" });
    expect(await w.run()).toMatchObject({ status: "ok" });
    // Beside one with an entry, the last two name only that one.
    await w.environments.create("prod");
    await w.secret("prod", "openai");
    await w.bind("track", "acme/app#1", "prod");
    expect((await w.run({}, relativeFolder)).detail).toBe(`workers of track acme/app#1 get no secrets: ${CAUSES[4]!.text}`);
    expect((await w.run()).detail).toBe(`workers of track acme/app#1 get no secrets: ${CAUSES[5]!.text}`);
  });
});

/** Whether a real start of a worker, with stubs for the machine, makes an egress file. */
async function startMakes(settings: Settings, sandboxRuns: boolean): Promise<"egress file" | "no egress file" | "refused"> {
  const stateDir = await tempDir();
  const live = new Map<string, TmuxSession>();
  const ref = parseTicketRef("acme/app#12");
  const service = new SessionService({
    tmux: {
      newSession: async ({ name }: NewSessionOptions) => void live.set(name, { name, alive: true, createdAt: "" }),
      list: async () => [...live.values()],
      send: async () => {},
      capture: async () => "",
      kill: async (name: string) => live.delete(name),
      attachCommand: () => [],
    },
    workspaces: {
      ensureWorktree: async () => {
        const path = join(stateDir, "worktree");
        await mkdir(path, { recursive: true });
        return { repoDir: join(stateDir, "repo"), path, branch: "klyro/12" };
      },
      removeWorktree: async () => {},
    },
    registry: new SessionRegistry(join(stateDir, "sessions.json")),
    config: configOf(settings),
    stateDir,
    clock: new FakeClock(),
    env: {},
    home: stateDir,
    warn: () => {},
    sandbox: { configDir: "/cfg/klyro", support: async () => support(sandboxRuns) },
    egressPorts: { free: async () => true, answers: async () => true },
    resolveRuntime: runtimeIn,
    secrets: { environments: new FakeEnvironments(), store: new FakeSecretStore() },
  });
  try {
    await service.startWorker(ref, { prompt: "go", track: parseTicketRef("acme/app#1") });
  } catch {
    expect(live.size).toBe(0);
    return "refused";
  }
  expect(live.size).toBe(1);
  return (await readEgressFile(stateDir, SessionService.nameFor("worker", ref))).kind === "ok" ? "egress file" : "no egress file";
}

it("a cause is named exactly when a worker's start makes no egress file, and none when the start is refused", async () => {
  const w = await bound();
  const both = [true, false];
  const seen = { "egress file": 0, "no egress file": 0, refused: 0 };
  for (const proxy of both) for (const runtime of ["claude-code", "cx"] as const) for (const sandbox of both) for (const runs of both) for (const whenUnavailable of ["refuse", "guard-only"] as const) {
    const settings: Settings = { proxy, runtime, sandbox, whenUnavailable };
    const start = await startMakes(settings, runs);
    seen[start]++;
    const { status, detail } = await w.run(settings, { readiness: async () => support(runs) });
    const what = JSON.stringify({ ...settings, runs, start });
    if (start === "no egress file") expect(detail, what).toMatch(/^workers of track acme\/app#1, repo acme\/lib get no secrets: /);
    else expect({ status, detail }, what).toEqual({ status: "ok", detail: "1 environment bound, all in order" });
  }
  // Each outcome was really reached.
  expect(seen).toEqual({ "egress file": 2, "no egress file": 16, refused: 14 });
});

it("names no cause when the workers' model server on this machine keeps every worker from starting", async () => {
  const w = await bound();
  expect(await w.run({ proxy: false }, { readiness: async () => ({ ok: false, detail: "no", cause: "model-server" }) })).toMatchObject({ status: "ok" });
});

describe("a bound environment", () => {
  it("whose binding does not count is named", async () => {
    const w = await bound();
    await w.edit((json) => delete json.repos["acme/lib"].signature);
    expect(await w.run()).toEqual({ status: "warn", detail: `the binding of repo acme/lib does not count: it is not signed; ${SIGN_AGAIN}` });
  });

  it("that is not there gives one finding, whatever else holds", async () => {
    const w = await world();
    await w.environments.create("gone");
    await w.bind("track", "acme/app#1", "gone");
    await w.edit((json) => delete json.environments.gone);
    expect(await w.run({ proxy: false })).toEqual({ status: "warn", detail: `the binding of track acme/app#1 does not count: no environment is named gone; ${SIGN_AGAIN}` });
  });

  it("with an entry and a broker command that do not count names both, and asks for no value of theirs", async () => {
    const w = await bound();
    await w.secret("prod", "old", {}, false);
    await w.broker("prod", "report", "db-user", false);
    await w.edit((json) => {
      json.environments.prod.secrets.old.hosts = ["evil.example.com"];
      json.environments.prod.commands.report.program = "/opt/fixture/other";
    });
    const { status, detail, fixes } = await w.run();
    expect({ status, fixes }).toEqual({ status: "warn", fixes: undefined });
    expect(detail).toMatch(new RegExp(`^secret old of prod does not count: [^;]+; ${SIGN_AGAIN}; broker command report of prod does not count: [^;]+; ${SIGN_AGAIN}$`));
  });

  it("with secrets that have no value, of an entry and of a broker command, gives each its command", async () => {
    const w = await bound();
    await w.secret("prod", "stripe", {}, false);
    await w.broker("prod", "report", "db-user", false);
    expect(await w.run()).toEqual({
      status: "warn",
      detail: "secret stripe of prod has no value in the secret store; secret db-user of prod has no value in the secret store",
      fixes: [storeFix("stripe"), storeFix("db-user")],
    });
  });

  it("gives the command once for a secret that two environments lack", async () => {
    const w = await world();
    for (const [name, repo] of [["one", "acme/one"], ["two", "acme/two"]] as const) {
      await w.environments.create(name);
      await w.secret(name, "stripe", {}, false);
      await w.bind("repo", repo, name);
    }
    const { detail, fixes } = await w.run();
    expect(detail).toBe("secret stripe of one has no value in the secret store; secret stripe of two has no value in the secret store");
    expect(fixes).toEqual([storeFix("stripe")]);
  });

  it("with a host outside the workers' allowlist names the secret and not the host", async () => {
    const w = await bound();
    const finding = { status: "warn", detail: "secret openai of prod has a host that sessions.network.allow does not have; klyro env show prod lists its hosts" };
    for (const allow of [[], ["other.example.com"], [`${HOST}:8443`]]) expect(await w.run({ allow }), allow.join()).toEqual(finding);
    for (const allow of [["*.example.com"], [`${HOST}:443`]]) expect(await w.run({ allow }), allow.join()).toMatchObject({ status: "ok" });
  });

  it("reaches a wildcard host only by an entry that covers it, and a package registry without one", async () => {
    const w = await world();
    await w.environments.create("prod");
    await w.secret("prod", "wild", { hosts: ["*.api.example.com"], wildcard: true });
    await w.secret("prod", "registry", { hosts: ["registry.npmjs.org"] });
    await w.bind("repo", "acme/app", "prod");
    for (const allow of [["*.example.com"], ["*.api.example.com"]]) expect(await w.run({ allow }), allow.join()).toMatchObject({ status: "ok" });
    for (const allow of [["api.example.com"], ["x.api.example.com"], ["*.x.api.example.com"]]) {
      expect((await w.run({ allow })).detail, allow.join()).toBe("secret wild of prod has a host that sessions.network.allow does not have; klyro env show prod lists its hosts");
    }
  });

  it("where nothing counts is named, and once for two bindings", async () => {
    const w = await world();
    await w.environments.create("empty");
    await w.bind("track", "acme/app#1", "empty");
    await w.bind("repo", "acme/app", "empty");
    expect(await w.run()).toEqual({ status: "warn", detail: "empty has no secret or broker command that counts" });
  });
});

describe("which bindings count", () => {
  it("leaves out a track that is not registered and one bound to no environment", async () => {
    const w = await world();
    await w.environments.create("empty");
    await w.bind("track", "acme/app#2", "empty");
    await w.environments.bindNone(parseTicketRef("acme/app#1"));
    expect(await w.run({ proxy: false })).toEqual({ status: "ok", detail: "no environment is bound" });
  });

  it("finds a track whose key differs from the registry's only in case", async () => {
    const w = await world();
    expect((await w.tracks.list()).map(({ ref }) => ref.key)).toEqual(["Acme/App#1"]);
    await w.environments.create("empty");
    await w.bind("track", "acme/app#1", "empty");
    expect(await w.run()).toMatchObject({ status: "warn", detail: "empty has no secret or broker command that counts" });
  });
});

describe("all in order", () => {
  it("says so for no binding, and reads neither the registry nor the store", async () => {
    const w = await world();
    const asked = () => expect.fail("asked");
    expect(await w.run({}, { tracks: { list: asked }, store: { list: asked } })).toEqual({ status: "ok", detail: "no environment is bound" });
  });

  it("says so for two environments, and names those with broker commands alone", async () => {
    const w = await bound();
    await w.environments.create("staging");
    await w.secret("staging", "openai");
    await w.bind("repo", "acme/site", "staging");
    expect(await w.run()).toEqual({ status: "ok", detail: "2 environments bound, all in order" });
    await brokerAlone(w);
    expect(await w.run()).toEqual({ status: "ok", detail: "3 environments bound, all in order; tools has broker commands alone, so its workers get no placeholder" });
    await w.environments.create("jobs");
    await w.broker("jobs", "report", "db-user");
    await w.bind("repo", "acme/jobs", "jobs");
    expect(await w.run()).toEqual({ status: "ok", detail: "4 environments bound, all in order; tools, jobs have broker commands alone, so their workers get no placeholder" });
  });
});

it("names 8 of 12 findings, and gives the fixes of those alone", async () => {
  const w = await bound();
  const names = Array.from({ length: 11 }, (_, i) => `key-${String.fromCharCode(97 + i)}`);
  for (const name of names) await w.secret("prod", name, {}, false);
  const { status, detail, fixes } = await w.run({ proxy: false });
  expect(status).toBe("warn");
  expect(detail).toMatch(/^workers of .*; and 4 more$/);
  const shown = names.slice(0, 7);
  expect(names.filter((name) => detail.includes(name))).toEqual(shown);
  expect(fixes).toEqual([link("sessions.network.egressProxy"), ...shown.map(storeFix)]);
});

describe("what cannot be read", () => {
  it("fails with the reason for the environments", async () => {
    const w = await bound();
    await writeFile(w.environments.file, `{"${MARKER}`);
    const result = await w.run();
    expect(result).toEqual({ status: "fail", detail: `${w.environments.file} is not a file Klyro wrote, or it was changed since: put back a copy of it, or move it away to start over` });
  });

  const fails = () => Promise.reject(new Error(MARKER));
  it.each<[string, Partial<SecretsCheckDeps>]>([
    ["the registered tracks", { tracks: { list: fails } }],
    ["the names in the secret store", { store: { list: fails } }],
    ["whether the sandbox can run here", { readiness: fails }],
    ["the environments", { environments: { snapshot: fails } }],
    ["the workers' runtime", { runtimeOf: () => { throw new Error(MARKER); } }],
  ])("fails without the error's text for %s", async (what, own) => {
    const w = await bound();
    expect(await w.run({}, own)).toEqual({ status: "fail", detail: `could not be checked: ${what}` });
  });

  it("warns for the config", async () => {
    expect(await checkSecrets({}, undefined, nothingBuilt)).toEqual({ status: "warn", detail: "not checked: the config cannot be read" });
  });
});

it("shows no host, header, variable, value, port or control character", async () => {
  const w = await bound();
  await w.secret("prod", "stripe", { hosts: ["closed.example.net"] }, false);
  await w.broker("prod", "report", "db-user", false);
  await w.secret("prod", "old");
  await w.edit((json) => (json.environments.prod.secrets.old.header = "X-Other-Header"));
  const { egressProxy: _none, ...security } = runtimeIn(configOf(), "claude-code").security;
  const evil = { ...runtimeIn(configOf(), "claude-code"), displayName: "Evil\u001b[31m\u202ex", security } as KnownRuntime;
  const results = [await w.run({}, { runtimeOf: () => evil }), await w.run({ proxy: false, allow: ["open.example.org:8443"] }), await w.run({}, relativeFolder)];
  const text = JSON.stringify(results.map(({ detail, fixes }) => [detail, fixes]));
  for (const hidden of [HOST, "closed.example.net", "open.example.org", "8443", HEADER, "X-Other-Header", "OPENAI_VAR", "STRIPE_VAR", "OLD_VAR", "DB_VAR", "/opt/fixture", MARKER]) expect(text).not.toContain(hidden);
  for (const { detail } of results) expect(detail).not.toMatch(/[\u0000-\u001f\u202e]/);
  expect(results[0]?.detail).toContain("Evil\\u001b[31m\\u202ex cannot use");
});

it.each(["KLYRO_ROLE", "KLYRO_SESSION"])("checks and reads nothing with %s set", async (variable) => {
  const w = await bound();
  const asked = vi.fn(() => expect.fail("asked"));
  const own: Partial<SecretsCheckDeps> = {
    env: { [variable]: "worker" },
    store: { list: asked },
    environments: { snapshot: asked },
    tracks: { list: asked },
    sessions: { stateDir: w.paths.stateDir, tmux: { list: asked }, registry: { list: asked, get: asked } },
  };
  expect(await w.run({}, own)).toEqual({ status: "ok", detail: "not checked in a Klyro session" });
  for (const config of [configOf(), undefined]) expect(await checkSecrets({ [variable]: "worker" }, config, nothingBuilt)).toEqual({ status: "ok", detail: "not checked in a Klyro session" });
  expect(asked).not.toHaveBeenCalled();
});

it("klyro doctor runs the check on what is on the machine, and links to the setting", async () => {
  const w = await bound();
  const doctor = async (config: unknown) => {
    await writeFile(w.paths.configFile, typeof config === "string" ? config : JSON.stringify(config));
    const checks = await runDoctor({
      env: { GITHUB_TOKEN: "test-token" },
      paths: w.paths,
      home: dirname(w.paths.configDir),
      run: fakeRunner((program) => ({ code: 0, stdout: program === "claude" ? "2.1.336 (Claude Code)\n" : `${program} 1.0\n` })).run,
      platform: "darwin",
      nodeVersion: "v26.13.1",
      clock: new FakeClock(),
      secretStore: w.store,
      github: { fetch: fakeGraphQlFetch({ body: { data: { viewer: { login: "octo" }, rateLimit: { remaining: 4900, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } } } }).fetch, throttle: false },
      keyExchange: async () => ({ protocol: "TLSv1.3", group: "X25519MLKEM768" }),
    });
    return checks.find(({ name }) => name === "environments");
  };
  const on = { sessions: { network: { egressProxy: true, allow: [HOST] } } };
  expect(await doctor(on)).toEqual({ name: "environments", status: "ok", detail: "1 environment bound, all in order" });
  expect(await doctor({ sessions: { network: { allow: [HOST] } } })).toEqual({
    name: "environments",
    status: "warn",
    detail: "workers of track acme/app#1, repo acme/lib get no secrets: sessions.network.egressProxy is off",
    fixes: [{ kind: "page", page: "/settings", setting: "sessions.network.egressProxy", label: expect.stringMatching(/^Open ".+" in Settings$/), command: "klyro config explain sessions.network.egressProxy" }],
  });
  expect(await doctor("{")).toEqual({ name: "environments", status: "warn", detail: "not checked: the config cannot be read" });
});
