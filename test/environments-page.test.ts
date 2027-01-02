/** The routes that change the environments, on the localhost page only: signed with the Mac's passkey where a change gives a worker more (klyro-sh/klyro#951). */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activityLog, type ContextDeps, environmentsService, environmentStore, identityStore } from "../src/context.js";
import { type EnvironmentChange, environmentSecretChallenge, PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { RemoteKeyStore } from "../src/decisions/remote-keys.js";
import { ReadAfterChangeError } from "../src/environments/service.js";
import { parseTicketRef } from "../src/refs.js";
import { API_PREFIX, type ServerSide } from "../src/web/api.js";
import { environmentChallengeSchema, environmentsSchema } from "../src/web/schemas-environments.js";
import { dispatch, errorAnswer, type Handling, localhostHandlers, recordingOf } from "../src/web/server.js";
import type { SignInPage } from "../src/web/signin.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

afterEach(() => void vi.restoreAllMocks());

const ORIGIN = "http://localhost:6767";
const TRACK = parseTicketRef("acme/app#1");
const EMPTY_VERSION = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
// It breaks the rule of every field it is put in.
const MARKER = "MARKER 5150 é";

const SECRET = { kind: "secret", environment: "prod", secret: "openai", hosts: ["B.example.com", "a.example.com", "a.example.com"], wildcard: false, header: "Authorization", prefix: "Bearer", variable: "OPENAI_API_KEY" };
const COMMAND = {
  kind: "command", environment: "prod", command: "report", program: "/opt/homebrew/bin/psql",
  args: ["--host=db.example.com", { prefix: "id=", kind: "number" }],
  variables: [{ variable: "PGPASSWORD", secret: "db" }, { variable: "DB_USER", secret: "db-user" }],
};
const TO_TRACK = { kind: "bind", target: "track", name: "https://github.com/Acme/App/issues/1", environment: "prod" };
const TO_REPO = { kind: "bind", target: "repo", name: "Acme/App", environment: "prod" };
const UNBIND = { kind: "unbind", target: "track", name: "Acme/App#1" };
type Body = Record<string, any>;

/** The localhost page's handlers over a state of its own. Requests go through `dispatch` with no port, so the suite runs in a worker's sandbox and in `klyro prove`. */
async function world(options: { passkey?: boolean } = {}) {
  const paths = await tempPaths();
  for (const dir of [paths.configDir, paths.stateDir]) await mkdir(dir, { recursive: true });
  const clock = new FakeClock();
  const deps: ContextDeps = { env: {}, paths, run: fakeRunner(() => undefined).run, clock };
  const passkeyFile = join(paths.stateDir, "passkey.json");
  const passkeys = new PasskeyStore(passkeyFile);
  const signer = new Signer({ passkeys, clock, origin: ORIGIN });
  const page = { origin: ORIGIN, onHost: () => true, peer: () => undefined, kind: "local-browser", passkey: async () => undefined, recovery: "" } as SignInPage;
  const said: string[] = [];
  const environments = environmentsService(deps, { machine: { platform: "darwin", home: paths.stateDir, tempRoots: [], programFolders: [] }, log: (line) => void said.push(line) });
  const handling = {
    signer, passkeys, clock, page, port: 6767, environments, identity: identityStore(deps),
    signInConfig: { signInOn: async () => false }, activity: activityLog(deps),
  } as unknown as Handling;
  const call = async (method: "GET" | "POST", path: string, body?: unknown, side: ServerSide = "local"): Promise<{ status: number; body: Body }> => {
    const url = `${API_PREFIX}/environments${path}`;
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url, headers: { origin: ORIGIN, "content-type": "application/json", "x-klyro": "1" } }) as unknown as IncomingMessage;
    let status = 0;
    let text = "";
    const res = { writeHead: (code: number) => ((status = code), res), end: (chunk?: unknown) => void (text += String(chunk ?? "")) };
    try {
      await dispatch(req, res as unknown as ServerResponse, new URL(url, ORIGIN), localhostHandlers(handling), side, recordingOf(handling, page));
    } catch (error) {
      // As startInboxServer answers an error dispatch does not know.
      status = 500;
      text = JSON.stringify({ error: (error as Error).message });
    }
    said.push(text);
    return { status, body: JSON.parse(text) as Body };
  };
  const register = async () => {
    const key = new SoftAuthenticator(ORIGIN);
    await signer.register(key.register(await signer.registrationOptions()) as never);
    return key;
  };
  const w = {
    paths, clock, passkeyFile, passkeys, signer, said, call, register,
    key: options.passkey === false ? new SoftAuthenticator(ORIGIN) : await register(),
    store: environmentStore(deps),
    file: join(paths.configDir, "environments.json"),
    text: () => readFile(w.file, "utf8").catch(() => undefined),
    get: async () => {
      const answer = await call("GET", "");
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      return environmentsSchema.parse(answer.body);
    },
    ask: async (change: unknown, version?: string) => call("POST", "/challenge", { change, version: version ?? (await w.store.version()) }),
    /** A challenge that must be given. */
    asked: async (change: unknown) => {
      const answer = await w.ask(change);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      environmentChallengeSchema.parse(answer.body);
      return answer.body;
    },
    sign: (content: unknown, assertion?: unknown) => call("POST", "/sign", { content, ...(assertion !== undefined ? { assertion } : {}) }),
    change: (change: unknown) => call("POST", "/change", { change }),
    /** Asks, signs and stores. */
    make: async (change: unknown) => {
      const { options, content } = await w.asked(change);
      const answer = await w.sign(content, w.key.sign(options as { challenge: string }));
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      return environmentsSchema.parse(answer.body);
    },
    lines: async () => (await readFile(join(paths.stateDir, "activity-log.jsonl"), "utf8").catch(() => "")).split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Body),
  };
  return w;
}
type World = Awaited<ReturnType<typeof world>>;

/** `prod` with `openai`, bound to the track and the repo. */
async function bound() {
  const w = await world();
  expect((await w.change({ kind: "create", environment: "prod" })).status).toBe(200);
  for (const change of [SECRET, TO_TRACK, TO_REPO]) await w.make(change);
  return w;
}

const issued = (w: World) => vi.spyOn(w.signer, "environmentOptions");

describe("a signed change", () => {
  it("is stored in its stored form, counts, and reaches the ticket", async () => {
    const w = await world();
    expect(await w.get()).toEqual({ version: EMPTY_VERSION, passkey: "registered", environments: [], bindings: [], stored: [] });
    await w.change({ kind: "create", environment: "prod" });
    const { content, before } = await w.asked(SECRET);
    const at = "2026-12-10T12:00:00.000Z";
    expect(content).toEqual({ ...SECRET, hosts: ["a.example.com", "b.example.com"], at });
    expect(before).toBeUndefined();
    await w.make(SECRET);
    await w.make(TO_TRACK);
    const view = await w.make(TO_REPO);
    const { kind: _k, environment: _e, ...entry } = content;
    expect(view).toEqual({
      version: await w.store.version(),
      passkey: "registered",
      environments: [{ name: "prod", secrets: [{ ...entry, counts: true }], commands: [] }],
      bindings: [
        { kind: "track", target: "acme/app#1", environment: "prod", counts: true },
        { kind: "repo", target: "acme/app", environment: "prod", counts: true },
      ],
      stored: [],
    });
    expect(await w.get()).toEqual(view);
    for (const track of [TRACK, parseTicketRef("acme/app#2")]) expect(await w.store.forTicket(track, "acme/app")).toMatchObject({ kind: "environment", name: "prod", secrets: [{ secret: "openai", hosts: ["a.example.com", "b.example.com"] }], refused: [] });
    const narrower = await w.asked({ ...SECRET, hosts: ["a.example.com"] });
    expect(narrower.before).toEqual({ ...entry, counts: true });
  });

  it("puts a broker command in its stored form, which counts and reaches the ticket", async () => {
    const w = await bound();
    const variables = [{ variable: "DB_USER", secret: "db-user" }, { variable: "PGPASSWORD", secret: "db" }];
    const { content, before } = await w.asked(COMMAND);
    expect(content).toEqual({ ...COMMAND, variables, at: "2026-12-10T12:00:00.000Z" });
    expect(before).toBeUndefined();
    const view = await w.make(COMMAND);
    const { kind: _k, environment: _e, ...row } = content;
    expect(view.environments[0]?.commands).toEqual([{ ...row, counts: true }]);
    expect(await w.get()).toEqual(view);
    const { at: _at, ...given } = row;
    expect(await w.store.forTicket(TRACK, "acme/app")).toMatchObject({ name: "prod", secrets: [{ secret: "openai" }], commands: [given], refusedCommands: [] });

    // Exactly so already, in whatever order the page names the variables.
    for (const change of [COMMAND, { ...COMMAND, variables }]) expect(await w.ask(change)).toMatchObject({ status: 409, body: { error: expect.stringContaining("nothing to sign") } });
    expect((await w.asked({ ...COMMAND, args: [] })).before).toEqual({ ...row, counts: true });
    const json = JSON.parse((await w.text()) ?? "") as Body;
    delete json.environments.prod.commands.report.signature;
    await writeFile(w.file, JSON.stringify(json));
    expect((await w.asked(COMMAND)).before).toEqual({ ...row, why: "it is not signed" });
    expect((await w.make(COMMAND)).environments[0]?.commands[0]?.counts).toBe(true);

    // A removal is not undone by a form or a signature from before it.
    const version = await w.store.version();
    const old = await w.asked({ ...COMMAND, args: [] });
    expect((await w.change({ kind: "remove-command", environment: "prod", command: "report" })).body.environments[0].commands).toEqual([]);
    const removed = await w.text();
    expect((await w.ask(COMMAND, version)).status).toBe(409);
    expect((await w.sign(old.content, w.key.sign(old.options))).status).toBe(403);
    expect(await w.text()).toBe(removed);
  });

  const OTHER_TIME = { at: "2026-12-10T12:00:01.000Z" };
  const changes: [string, Body, Body[]][] = [
    ["an entry", { ...SECRET, hosts: ["c.example.com"] }, [{ environment: "test" }, { secret: "other" }, { hosts: ["d.example.com"] }, { wildcard: true }, { header: "X-Key" }, { prefix: "" }, { variable: "OTHER" }, OTHER_TIME]],
    ["a command", COMMAND, [{ environment: "test" }, { command: "other" }, { program: "/opt/x/psql" }, { args: [] }, { args: [...COMMAND.args].reverse() }, { args: [COMMAND.args[0], { prefix: "id=", kind: "word" }] }, { variables: [{ variable: "PGPASSWORD", secret: "other" }] }, OTHER_TIME]],
    ["a binding", { ...TO_TRACK, name: "acme/app#2" }, [{ target: "repo" }, { name: "acme/app#3" }, { environment: "test" }, OTHER_TIME]],
    ["an unbinding", UNBIND, [{ name: "acme/app#2" }, { environment: "test" }, { environment: null }, OTHER_TIME]],
  ];
  it.each(changes)("(%s) is refused with 403 without a fresh signature over exactly it, and the file stays", async (_what, change, others) => {
    const w = await bound();
    await w.change({ kind: "create", environment: "test" });
    const before = await w.text();
    const lines = (await w.lines()).length;
    const refused = async (name: string, content: unknown, assertion?: unknown) => {
      expect((await w.sign(content, assertion)).status, name).toBe(403);
      expect(await w.text(), name).toBe(before);
    };
    const fresh = async (of: unknown = change) => {
      const { options, content } = await w.asked(of);
      return { content, assertion: w.key.sign(options as { challenge: string }) };
    };
    await refused("no assertion", (await fresh()).content);
    for (const other of others) {
      const { content, assertion } = await fresh();
      await refused(JSON.stringify(other), { ...content, ...other }, assertion);
      // Its challenge is used up, also for the right content.
      await refused("used", content, assertion);
    }
    for (const [name, kind] of changes) {
      if (kind.kind === change.kind) continue;
      await refused(name, (await fresh()).content, (await fresh(kind)).assertion);
    }
    const old = await fresh();
    w.clock.advance(2 * 60_000);
    await refused("expired", old.content, old.assertion);
    const ruling = await w.signer.rulingOptions({ repo: "acme/app", id: "M-000000", text: "a fact", at: old.content.at });
    await refused("a ruling's", (await fresh()).content, w.key.sign(ruling));
    const { options, content } = await w.asked(change);
    w.key.counter = ((await w.passkeys.read())?.counter ?? 0) - 1;
    await refused("the stored counter", content, w.key.sign(options as { challenge: string }));
    expect(await w.lines()).toHaveLength(lines);
    // And with a right one it is made.
    await w.make(change);
    expect(await w.text()).not.toBe(before);
  });

  it("is refused once the environments are not as the owner saw them", async () => {
    const w = await bound();
    const old = await w.store.version();
    const wide = await w.asked({ ...SECRET, hosts: ["a.example.com", "b.example.com", "c.example.com"] });
    const wideSigned = w.key.sign(wide.options);
    await w.make({ ...SECRET, hosts: ["a.example.com"] });
    const narrow = await w.text();
    expect(await w.sign(wide.content, wideSigned)).toMatchObject({ status: 403, body: { error: expect.stringContaining("look again and sign again") } });
    expect(await w.text()).toBe(narrow);
    const options = issued(w);
    expect(await w.ask(SECRET, old)).toMatchObject({ status: 409, body: { error: expect.stringContaining("look again") } });
    expect(options).not.toHaveBeenCalled();
    options.mockRestore();

    const again = await w.asked(SECRET);
    const rebind = await w.asked({ ...TO_REPO, name: "acme/other" });
    const version = await w.store.version();
    await w.change({ kind: "remove-secret", environment: "prod", secret: "openai" });
    const removed = await w.text();
    expect((await w.sign(again.content, w.key.sign(again.options))).status).toBe(403);
    expect((await w.sign(rebind.content, w.key.sign(rebind.options))).status).toBe(403);
    expect((await w.ask(SECRET, version)).status).toBe(409);
    expect(await w.text()).toBe(removed);

    const { options: asked, content } = await w.asked({ ...TO_TRACK, name: "acme/app#2" });
    await w.change({ kind: "unbind", target: "repo", name: "acme/app" });
    const unbound = await w.text();
    expect((await w.sign(content, w.key.sign(asked as { challenge: string }))).status).toBe(403);
    expect(await w.text()).toBe(unbound);
  });

  it("removes a track's binding while a repo has an environment, which the unsigned way refuses", async () => {
    const w = await bound();
    const before = await w.text();
    expect(await w.change(UNBIND)).toMatchObject({ status: 409, body: { error: expect.stringContaining("needs your passkey") } });
    expect(await w.text()).toBe(before);
    const asked = await w.asked(UNBIND);
    expect(asked).toMatchObject({ content: { kind: "unbind", target: "track", name: "acme/app#1", environment: "prod" }, before: { environment: "prod", counts: true }, repos: [{ repo: "acme/app", environment: "prod" }] });
    await w.change({ kind: "create", environment: "test" });
    await w.make({ ...TO_REPO, environment: "test" });
    await w.make(UNBIND);
    expect(await w.store.forTicket(TRACK, "acme/app")).toMatchObject({ name: "test" });

    await w.change({ kind: "bind-none", track: "acme/app#1" });
    expect((await w.change(UNBIND)).status).toBe(409);
    const none = await w.asked(UNBIND);
    expect(none).toMatchObject({ content: { environment: null }, before: { environment: null, counts: true } });
    await w.make(TO_TRACK);
    expect((await w.sign(none.content, w.key.sign(none.options))).status).toBe(403);
    const named = await w.asked(UNBIND);
    await w.change({ kind: "bind-none", track: "acme/app#1" });
    expect((await w.sign(named.content, w.key.sign(named.options))).status).toBe(403);
    await w.make(UNBIND);
    expect((await w.get()).bindings).toEqual([{ kind: "repo", target: "acme/app", environment: "test", counts: true }]);
  });

  it("needs a passkey on the Mac that can be read, before any challenge is made or used", async () => {
    const w = await bound();
    const { options, content } = await w.asked({ ...SECRET, prefix: "" });
    const assertion = w.key.sign(options as { challenge: string });
    const kept = await readFile(w.passkeyFile, "utf8");
    const made = issued(w);
    const checked = vi.spyOn(w.signer, "verifyEnvironment");
    for (const [state, text] of [["missing", undefined], ["unreadable", "{"]] as const) {
      if (text === undefined) await rm(w.passkeyFile);
      else await writeFile(w.passkeyFile, text);
      for (const answer of [await w.ask({ ...SECRET, prefix: "" }), await w.ask(COMMAND), await w.sign(content, assertion)]) expect(answer, state).toMatchObject({ status: 409, body: { error: expect.stringMatching(/register (one|a new one) under Passkey in Settings/) } });
      const view = await w.get();
      expect(view.passkey).toBe(state);
      expect(view.environments[0]?.secrets[0]?.why).toMatch(/passkey/);
    }
    expect(made).not.toHaveBeenCalled();
    expect(checked).not.toHaveBeenCalled();
    await writeFile(w.passkeyFile, kept);
    expect((await w.sign(content, assertion)).status).toBe(200);
  });

  it("can be signed again, unchanged, after the passkey was replaced", async () => {
    const w = await bound();
    await w.passkeys.remove();
    w.key = await w.register();
    const view = await w.get();
    const other = "signed with another passkey than the registered one";
    expect([...view.bindings, ...(view.environments[0]?.secrets ?? [])].map(({ why, counts }) => [why, counts])).toEqual([[other, undefined], [other, undefined], [other, undefined]]);
    expect((await w.asked(SECRET)).before).toMatchObject({ why: other });
    expect((await w.make(SECRET)).environments[0]?.secrets[0]?.counts).toBe(true);
    expect((await w.make(TO_TRACK)).bindings[0]?.counts).toBe(true);
  });
});

describe("a challenge", () => {
  it("is refused before the passkey is asked", async () => {
    const w = await bound();
    await w.change({ kind: "create", environment: "test" });
    const made = issued(w);
    const cases: [Body, number, string][] = [
      [{ ...SECRET, hosts: ["localhost"] }, 400, "a host is"],
      [{ ...SECRET, hosts: [] }, 400, "1 to 20 hosts"],
      [{ ...SECRET, wildcard: true }, 400, "wildcard"],
      [{ ...SECRET, header: "Host" }, 400, "header"],
      [{ ...SECRET, variable: "PATH" }, 400, "variable"],
      [{ ...COMMAND, command: "Bad" }, 400, "a command's name is"],
      [{ ...COMMAND, program: "/bin/sh" }, 400, "that program is a shell"],
      [{ ...COMMAND, program: `/${"a".repeat(1000)}` }, 400, "a program is"],
      [{ ...COMMAND, args: ["a".repeat(1001)] }, 400, "a fixed argument is"],
      [{ ...COMMAND, args: [{ prefix: "a".repeat(201), kind: "word" }] }, 400, "the text before a place is"],
      [{ ...COMMAND, args: Array.from({ length: 33 }, () => "a") }, 400, "at most 32 arguments"],
      [{ ...COMMAND, args: [{ prefix: "", kind: "constructor" }] }, 400, "a place is one of the kinds"],
      [{ ...COMMAND, variables: [] }, 400, "1 to 10 variables"],
      [{ ...COMMAND, environment: "gone" }, 409, "no environment is named gone"],
      [{ ...TO_TRACK, environment: "Bad" }, 400, "an environment's name is"],
      [{ ...TO_TRACK, name: "acme/app" }, 400, "a track is"],
      [{ ...TO_REPO, name: "acme/app#1" }, 400, "a repo is"],
      [{ ...SECRET, environment: "gone" }, 409, "no environment is named gone"],
      [{ ...SECRET, secret: "twin" }, 409, "has the variable OPENAI_API_KEY already"],
      [{ ...TO_REPO, environment: "gone" }, 409, "no environment is named gone"],
      [{ ...UNBIND, name: "acme/app#9" }, 409, "is not bound"],
      [SECRET, 409, "nothing to sign"],
      [TO_TRACK, 409, "nothing to sign"],
      [TO_REPO, 409, "nothing to sign"],
    ];
    for (const [change, status, error] of cases) expect(await w.ask(change), JSON.stringify(change)).toMatchObject({ status, body: { error: expect.stringContaining(error) } });
    await w.change({ kind: "unbind", target: "repo", name: "acme/app" });
    expect(await w.ask(UNBIND)).toMatchObject({ status: 409, body: { error: expect.stringContaining("needs no signature") } });
    expect(made).not.toHaveBeenCalled();
  });

  it("is given by no Tailscale page's signer, for any of the four kinds", async () => {
    const w = await world();
    const origin = "https://mac.tail1234.ts.net:8443";
    const remote = new Signer({ remoteKeys: new RemoteKeyStore(join(w.paths.stateDir, "remote-keys.json"), w.clock), clock: w.clock, origin });
    const at = "2026-12-10T12:00:00.000Z";
    const changes: EnvironmentChange[] = [
      { kind: "environment-secret", content: { environment: "prod", secret: "openai", hosts: ["a.example.com"], wildcard: false, header: "X", prefix: "", variable: "A", at } },
      { kind: "environment-command", content: { environment: "prod", command: "report", program: "/opt/psql", args: [], variables: [{ variable: "A", secret: "db" }], at } },
      { kind: "environment-binding", content: { kind: "repo", target: "acme/app", environment: "prod", at } },
      { kind: "environment-unbinding", content: { track: "acme/app#1", environment: null, at } },
    ];
    for (const change of changes) {
      await expect(remote.environmentOptions(change, "")).rejects.toThrow("only on the localhost page");
      await expect(remote.verifyEnvironment(change, undefined, "")).rejects.toThrow("only on the localhost page");
    }
  });
});

describe("a change without a signature", () => {
  it("is made, or refused by a rule or by the store", async () => {
    const w = await bound();
    await w.make(COMMAND);
    const works: Body[] = [
      { kind: "remove-command", environment: "prod", command: "report" },
      { kind: "create", environment: "test" },
      { kind: "remove-secret", environment: "prod", secret: "openai" },
      { kind: "bind-none", track: "https://github.com/Acme/App/issues/7" },
      { kind: "unbind", target: "repo", name: "Acme/App" },
      { kind: "unbind", target: "track", name: "Acme/App#1" },
      { kind: "remove-environment", environment: "prod" },
    ];
    for (const change of works) {
      const answer = await w.change(change);
      expect(answer.status, JSON.stringify(change)).toBe(200);
      environmentsSchema.parse(answer.body);
    }
    expect(await w.get()).toMatchObject({ environments: [{ name: "test", secrets: [], commands: [] }], bindings: [{ kind: "track", target: "acme/app#7", environment: null, counts: true }] });
    const before = await w.text();
    const refused: [Body, number][] = [
      [{ kind: "create", environment: "Bad" }, 400],
      [{ kind: "remove-secret", environment: "test", secret: "Bad" }, 400],
      [{ kind: "remove-command", environment: "test", command: "Bad" }, 400],
      [{ kind: "remove-command", environment: "test", command: "gone" }, 409],
      [{ kind: "remove-command", environment: "gone", command: "report" }, 409],
      [{ kind: "remove-environment", environment: "" }, 400],
      [{ kind: "bind-none", track: "acme/app" }, 400],
      [{ kind: "unbind", target: "track", name: "x" }, 400],
      [{ kind: "unbind", target: "repo", name: "x" }, 400],
      [{ kind: "create", environment: "test" }, 409],
      [{ kind: "remove-secret", environment: "test", secret: "gone" }, 409],
      [{ kind: "remove-environment", environment: "gone" }, 409],
      [{ kind: "unbind", target: "repo", name: "acme/app" }, 409],
      [{ kind: "bind", target: "repo", name: "acme/app", environment: "test" }, 400],
    ];
    for (const [change, status] of refused) expect((await w.change(change)).status, JSON.stringify(change)).toBe(status);
    expect(await w.text()).toBe(before);
  });
});

describe("the activity log", () => {
  it("has one line for each change made, and none for a challenge, a read or a refusal", async () => {
    const w = await bound();
    await w.make(COMMAND);
    await w.change({ kind: "remove-command", environment: "prod", command: "report" });
    await w.make(UNBIND);
    await w.get();
    await w.ask(SECRET);
    await w.sign({ ...SECRET, at: "x" });
    await w.change({ kind: "create", environment: "prod" });
    for (const change of [{ kind: "bind-none", track: "Acme/App#1" }, { kind: "remove-secret", environment: "prod", secret: "openai" }, { kind: "unbind", target: "repo", name: "Acme/App" }, { kind: "unbind", target: "track", name: "Acme/App#1" }, { kind: "remove-environment", environment: "prod" }]) await w.change(change);
    expect((await w.lines()).map(({ action, subject, signed, ok }) => [action, subject, signed, ok])).toEqual([
      ["postEnvironmentChange", "create prod", false, true],
      ["postEnvironmentSign", "secret prod openai", true, true],
      ["postEnvironmentSign", "bind track acme/app#1 prod", true, true],
      ["postEnvironmentSign", "bind repo acme/app prod", true, true],
      ["postEnvironmentSign", "command prod report", true, true],
      ["postEnvironmentChange", "remove-command prod report", false, true],
      ["postEnvironmentSign", "unbind track acme/app#1", true, true],
      ["postEnvironmentChange", "bind-none acme/app#1", false, true],
      ["postEnvironmentChange", "remove-secret prod openai", false, true],
      ["postEnvironmentChange", "unbind repo acme/app", false, true],
      ["postEnvironmentChange", "unbind track acme/app#1", false, true],
      ["postEnvironmentChange", "remove-environment prod", false, true],
    ]);
  });

  it("says that a change may be incomplete when the answer cannot be built after it", async () => {
    const AFTER = "the change was made, but the environments cannot be read again; look again to see why";
    const w = await world();
    await w.change({ kind: "create", environment: "prod" });
    const { options, content } = await w.asked(SECRET);
    const { EnvironmentStore, EnvironmentsUnreadable } = await import("../src/environments/store.js");
    vi.spyOn(EnvironmentStore.prototype, "snapshot").mockRejectedValueOnce(new EnvironmentsUnreadable("the file is broken")).mockRejectedValueOnce(new Error(MARKER));
    for (const answer of [await w.sign(content, w.key.sign(options as { challenge: string })), await w.change({ kind: "create", environment: "test" })]) expect(answer).toEqual({ status: 500, body: { error: AFTER } });
    // The server knows this error by its name, and only answers it.
    expect(errorAnswer(new ReadAfterChangeError())).toEqual({ status: 500, message: AFTER });
    // The log says why, without the text of an error that may repeat the file.
    expect(w.said.filter((line) => line.startsWith("The environments"))).toEqual(["the file is broken", "Error"].map((why) => `The environments were changed, but they cannot be read again: ${why}`));
    expect(w.said.join("\n")).not.toContain("MARKER");
    vi.restoreAllMocks();
    expect((await w.get()).environments.map(({ name, secrets }) => [name, secrets.length])).toEqual([["prod", 1], ["test", 0]]);
    expect((await w.lines()).map(({ signed, ok }) => [signed, ok])).toEqual([[false, true], [true, false], [false, false]]);
  });
});

describe("GET /environments", () => {
  it("says why an entry or a binding does not count", async () => {
    const w = await bound();
    await w.make({ ...SECRET, secret: "twin", variable: "TWIN" });
    const json = JSON.parse((await w.text()) ?? "") as Body;
    // Signed by hand with the Mac's key: what only the rules, and not the signature, can refuse.
    const nonce = Buffer.from("0123456789abcdef");
    const signed = (secret: string, own: Body) => {
      const { kind: _k, ...rest } = SECRET;
      const entry = { ...rest, hosts: ["a.example.com"], at: "2026-12-10T12:00:00.000Z", secret, ...own } as Parameters<typeof environmentSecretChallenge>[1];
      const assertion = w.key.sign({ challenge: Buffer.from(environmentSecretChallenge(nonce, entry)).toString("base64url") });
      const { environment: _e, secret: _s, ...stored } = entry;
      return { ...stored, signature: { credentialId: w.key.id, nonce: nonce.toString("base64url"), assertion } };
    };
    json.environments.prod.secrets.twin = signed("twin", {});
    json.environments.prod.secrets.bad = signed("bad", { hosts: ["api.github.com"], variable: "BAD" });
    json.tracks["acme/app#8"] = { environment: null };
    json.environments.other = { secrets: {} };
    await writeFile(w.file, JSON.stringify(json));
    await w.make({ ...TO_TRACK, name: "acme/app#9", environment: "other" });
    const after = JSON.parse((await w.text()) ?? "") as Body;
    delete after.environments.other;
    await writeFile(w.file, JSON.stringify(after));
    const view = await w.get();
    expect(Object.fromEntries((view.environments[0]?.secrets ?? []).map(({ secret, why, counts }) => [secret, why ?? counts]))).toEqual({
      openai: "the secret twin has the same variable",
      twin: "the secret openai has the same variable",
      bad: expect.stringContaining("code host or tracker"),
    });
    expect(Object.fromEntries(view.bindings.map(({ target, why, counts }) => [target, why ?? counts]))).toEqual({ "acme/app#1": true, "acme/app#8": true, "acme/app#9": "no environment is named other", "acme/app": true });
  });

  it("answers without `stored` when the secret store cannot be listed, logs why, and never says a value", async () => {
    const w = await bound();
    const store = join(w.paths.configDir, "secrets.sops.json");
    const enc = `ENC[${MARKER}]`;
    await writeFile(store, JSON.stringify({ values: { openai: enc }, sops: { age: [{ recipient: `age1${"q".repeat(58)}`, enc: "x" }], lastmodified: "x", mac: enc, version: "3.10.0" } }));
    expect((await w.get()).stored).toEqual(["openai"]);
    const failed = () => w.said.filter((line) => line.includes("cannot be listed"));
    expect(failed()).toEqual([]);
    await writeFile(store, `{"${MARKER}`);
    const view = await w.get();
    expect(view).not.toHaveProperty("stored");
    expect(view.environments[0]?.secrets).toHaveLength(1);
    expect(failed()).toEqual([expect.stringMatching(/cannot be listed: \w+\. Run `klyro secret list`/)]);
    expect(w.said.join("\n")).not.toContain("MARKER");
  });
});

it("refuses a broken file with 409 on all four routes, with none of its text", async () => {
  const w = await bound();
  const { options, content } = await w.asked({ ...SECRET, prefix: "" });
  await writeFile(w.file, `{"${MARKER}`);
  const answers = [await w.call("GET", ""), await w.ask(SECRET, "x"), await w.sign(content, w.key.sign(options as { challenge: string })), await w.change({ kind: "create", environment: "test" })];
  for (const answer of answers) expect(answer).toMatchObject({ status: 409, body: { error: expect.stringContaining("not a file Klyro wrote") } });
  expect(w.said.join("\n")).not.toContain("MARKER");
  expect(await w.text()).toBe(`{"${MARKER}`);
});

it("repeats nothing of a field that breaks a rule or of a body that does not fit", async () => {
  const w = await bound();
  const before = await w.text();
  const lines = (await w.lines()).length;
  const version = await w.store.version();
  const bad: Body[] = [
    ...["environment", "secret", "header", "prefix", "variable"].map((field) => ({ ...SECRET, [field]: MARKER })),
    { ...SECRET, hosts: [MARKER] },
    ...["environment", "command", "program"].map((field) => ({ ...COMMAND, [field]: MARKER })),
    { ...COMMAND, program: `/opt/${MARKER}/bash` },
    { ...COMMAND, args: [`${MARKER}\n`] },
    { ...COMMAND, args: [{ prefix: `${MARKER}\n`, kind: "word" }] },
    { ...COMMAND, args: [{ prefix: "", kind: MARKER }] },
    { ...COMMAND, variables: [{ variable: MARKER, secret: "db" }] },
    { ...COMMAND, variables: [{ variable: "A", secret: MARKER }] },
    ...[TO_TRACK, TO_REPO].flatMap((change) => [{ ...change, name: MARKER }, { ...change, environment: MARKER }]),
    { ...UNBIND, name: MARKER },
  ];
  for (const change of bad) {
    expect((await w.ask(change, version)).status, JSON.stringify(change)).toBe(400);
    const content = { ...change, at: "x", ...(change.kind === "unbind" ? { environment: MARKER } : {}) };
    expect((await w.sign(content)).status, JSON.stringify(change)).toBe(403);
    expect((await w.sign(content, { id: "x" })).status).toBe(403);
  }
  for (const change of [{ kind: "create", environment: MARKER }, { kind: "remove-secret", environment: MARKER, secret: "a" }, { kind: "remove-secret", environment: "prod", secret: MARKER }, { kind: "remove-command", environment: MARKER, command: "a" }, { kind: "remove-command", environment: "prod", command: MARKER }, { kind: "remove-environment", environment: MARKER }, { kind: "bind-none", track: MARKER }, { kind: "unbind", target: "track", name: MARKER }, { kind: "unbind", target: "repo", name: MARKER }]) {
    expect((await w.change(change)).status, JSON.stringify(change)).toBe(400);
  }
  const text = "the body is not a change of an environment; nothing was changed";
  for (const path of ["/challenge", "/sign", "/change"]) {
    for (const body of [{ [MARKER]: 1 }, MARKER, { change: { kind: MARKER }, version }, { content: { ...SECRET, [MARKER]: 1 } }, { change: { kind: "create", environment: MARKER.repeat(50) } }]) expect(await w.call("POST", path, body)).toEqual({ status: 400, body: { error: text } });
  }
  expect(w.said.join("\n")).not.toContain("MARKER");
  expect(await w.lines()).toHaveLength(lines);
  expect(await w.text()).toBe(before);
});

it("is refused over Tailscale, with remote.full off and on", async () => {
  const w = await bound();
  const before = await w.text();
  for (const side of ["remote", "remote-full"] as const) {
    for (const [method, path, body] of [["GET", "", undefined], ["POST", "/challenge", { change: SECRET, version: "x" }], ["POST", "/challenge", { change: COMMAND, version: "x" }], ["POST", "/change", { change: { kind: "remove-command", environment: "prod", command: "report" } }], ["POST", "/sign", { content: SECRET }], ["POST", "/change", { change: { kind: "create", environment: "test" } }]] as const) expect((await w.call(method, path, body, side)).status, `${side} ${path}`).toBe(403);
  }
  expect(await w.text()).toBe(before);
});
