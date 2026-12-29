import type * as fsPromises from "node:fs/promises";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdminService } from "../src/commands/admin.js";
import { activityLog, type ContextDeps, identityStore } from "../src/context.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry, tracksFile } from "../src/tracks/registry.js";
import { API_PREFIX, type ServerSide } from "../src/web/api.js";
import { linearConnectionResultSchema, linearPlanSchema, linearTeamsSchema } from "../src/web/schemas-admin.js";
import { dispatch, type Handling, localhostHandlers, recordingOf } from "../src/web/server.js";
import type { LinearConnectionAction, LinearSeen } from "../src/web/shared-admin.js";
import type { SignInPage } from "../src/web/signin.js";
import type { WebViews } from "../src/web/views.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

/** Counts the renames onto config.json, and can make them fail. */
const renames: { config: number; fails: boolean } = vi.hoisted(() => ({ config: 0, fails: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof fsPromises>();
  const rename: typeof real.rename = async (from, to) => {
    if (basename(String(to)) === "config.json") {
      renames.config += 1;
      if (renames.fails) throw Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" });
    }
    return real.rename(from, to);
  };
  return { ...real, rename };
});
afterEach(() => {
  renames.fails = false;
  vi.restoreAllMocks();
});

const ORIGIN = "http://localhost:6767";
// Its base64 and URL-encoded forms differ from the value itself.
const KEY = "fixture+first/value=1";
const APP = { id: "11111111-1111-4111-8111-111111111111", key: "APP", name: "App team" };
const ENG = { id: "22222222-2222-4222-8222-222222222222", key: "ENG", name: "Engineering" };
const MAPPING = { workspace: "example", prefix: "APP", team: APP.id, repo: "owner/app" };
const CONNECTED = { providers: { tracker: "linear", linear: MAPPING } };
const FRESH: LinearSeen = { tracker: "github", linear: null, stops: [] };
const CONNECT: LinearConnectionAction = { id: "linear-connect", mapping: MAPPING, seen: FRESH };
const DISCONNECT: LinearConnectionAction = { id: "linear-disconnect", seen: FRESH };
const ASK = { action: "linear-connect", team: "app", repo: "Owner/App" };
/** A registered track of MAPPING, and one of another workspace. */
const OWN = "linear:example:owner/app:APP-1";
const ELSEWHERE = "linear:another:owner/app:APP-3";
const COMMANDS = /`klyro linear connect` or `klyro linear disconnect`/;

/** What the fake Linear holds now; a test changes it between a plan and its save. */
interface Linear {
  workspace: string;
  teams: Array<typeof APP>;
  /** Answers in place of the data. */
  answer?: () => Response;
}

interface Answer {
  readonly status: number;
  readonly body: Record<string, any>;
}

interface Options {
  readonly config?: unknown;
  readonly key?: string | null;
  readonly passkey?: boolean;
  readonly linear?: Partial<Linear>;
  readonly tracks?: readonly string[];
}

/** The localhost page's handlers over a state of its own, as in linear-key-page.test.ts, with a fake Linear. */
async function world(options: Options = {}) {
  const paths = await tempPaths();
  for (const dir of [paths.configDir, paths.stateDir]) await mkdir(dir, { recursive: true });
  const config = options.config ?? {};
  await writeFile(paths.configFile, typeof config === "string" ? config : JSON.stringify(config));
  if (options.key !== null) await writeFile(join(paths.configDir, "linear.key"), options.key ?? KEY, { mode: 0o600 });
  const registry = new TrackRegistry(tracksFile(paths.configDir));
  const track = (ref: string) => registry.add(parseTicketRef(ref), new Date(0));
  for (const ref of options.tracks ?? []) await track(ref);
  const linear: Linear = { workspace: "example", teams: [ENG, APP], ...options.linear };
  const linearFetch = vi.fn<typeof fetch>(async (_url, init) => {
    if (linear.answer !== undefined) return linear.answer();
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { id?: string } };
    const viewer = { organization: { urlKey: linear.workspace } };
    if (!query.includes("teams(")) return Response.json({ data: { viewer, team: linear.teams.find(({ id }) => id === variables.id) } });
    return Response.json({ data: { viewer, teams: { nodes: linear.teams, pageInfo: { hasNextPage: false, endCursor: null } } } });
  });
  const clock = new FakeClock();
  const { run } = fakeRunner((program) => (program === "gh" ? { stdout: "true\n" } : undefined));
  const deps: ContextDeps = { env: { GH_TOKEN: "fixture" }, paths, run, clock, linearFetch };
  const passkeys = new PasskeyStore(join(paths.stateDir, "passkey.json"));
  const signer = new Signer({ passkeys, clock, origin: ORIGIN });
  const page = { origin: ORIGIN, onHost: () => true, peer: () => undefined, kind: "local-browser", passkey: async () => undefined, recovery: "" } as SignInPage;
  const logged: string[] = [];
  const handling = {
    signer, passkeys, clock, page, port: 6767, admin: createAdminService(deps, {} as WebViews, passkeys), identity: identityStore(deps),
    signInConfig: { signInOn: async () => false }, activity: activityLog(deps), log: (line: string) => void logged.push(line),
  } as unknown as Handling;
  /** Every answer, as text. */
  const said: string[] = [];
  const raw = async (method: "GET" | "POST", path: string, body?: unknown, side: ServerSide = "local"): Promise<Answer> => {
    const url = `${API_PREFIX}${path}`;
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url, headers: { origin: ORIGIN, "content-type": "application/json", "x-klyro": "1" } }) as unknown as IncomingMessage;
    let status = 0;
    let text = "";
    const res = {
      writeHead: (code: number) => {
        status = code;
        return res;
      },
      end: (chunk?: unknown) => void (text += String(chunk ?? "")),
    };
    try {
      await dispatch(req, res as unknown as ServerResponse, new URL(url, ORIGIN), localhostHandlers(handling), side, recordingOf(handling, page));
    } catch (error) {
      // As startInboxServer answers an error dispatch does not know.
      status = 500;
      text = JSON.stringify({ error: (error as Error).message });
    }
    said.push(text);
    return { status, body: JSON.parse(text) as Record<string, any> };
  };
  const key = new SoftAuthenticator(ORIGIN);
  if (options.passkey !== false) await signer.register(key.register(await signer.registrationOptions()) as never);
  const sign = async (action: unknown) => {
    const challenge = await raw("POST", "/admin/sign", { action: { kind: "admin", action } });
    expect(challenge.status, JSON.stringify(challenge.body)).toBe(200);
    return key.sign(challenge.body as { challenge: string });
  };
  const teams = (side?: ServerSide) => raw("GET", "/admin/linear-teams", undefined, side);
  const plan = (body: unknown, side?: ServerSide) => raw("POST", "/admin/linear-plan", body, side);
  const send = (body: unknown, side?: ServerSide) => raw("POST", "/admin/linear-connection", body, side);
  /** What the page is to sign after a plan. */
  const planned = async (body: { action: string }): Promise<LinearConnectionAction> => {
    const answer = await plan(body);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    linearPlanSchema.parse(answer.body);
    const { mapping, seen } = answer.body;
    return { id: body.action, ...(mapping !== undefined ? { mapping } : {}), seen } as LinearConnectionAction;
  };
  const save = async (action: LinearConnectionAction) => send({ action, assertion: await sign(action) });
  const text = (file: string) => readFile(file, "utf8").catch(() => "");
  const rows = async (name: string) => (await text(join(paths.stateDir, name))).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  return {
    paths, linear, linearFetch, signer, teams, plan, planned, send, sign, save, track, logged, said,
    config: async () => JSON.parse(await text(paths.configFile)) as Record<string, unknown>,
    setConfig: (value: unknown) => writeFile(paths.configFile, JSON.stringify(value)),
    /** What a refusal must leave as it was: the settings, their log and the key. */
    bytes: async () => [await text(paths.configFile), await text(join(paths.stateDir, "settings.log")), await text(join(paths.configDir, "linear.key"))],
    settingsLog: join(paths.stateDir, "settings.log"),
    settingsLines: () => rows("settings.log"),
    activity: () => rows("activity-log.jsonl"),
  };
}

type World = Awaited<ReturnType<typeof world>>;

/** Leaves exactly `count` registered tracks, all of a workspace that MAPPING does not name, in one write. */
async function manyTracks(w: World, count: number): Promise<void> {
  const file = tracksFile(w.paths.configDir);
  await writeFile(file, JSON.stringify({ version: 1, tracks: [] }));
  await w.track(ELSEWHERE);
  const stored = JSON.parse(await readFile(file, "utf8")) as { tracks: unknown[] };
  const one = JSON.stringify(stored.tracks[0]);
  stored.tracks = Array.from({ length: count }, (_, n) => JSON.parse(one.replaceAll(/app-3/gi, `APP-${n + 1}`)) as unknown);
  await writeFile(file, JSON.stringify(stored));
}

describe("GET /admin/linear-teams", () => {
  it("answers the teams sorted by prefix, and each known repo once, sorted and in lower case", async () => {
    const w = await world({ config: { providers: { linear: { ...MAPPING, repo: "owner/mapped" } } }, tracks: ["O/Zeta#1", "o/zeta#2", "linear:example:owner/mapped:APP-1", "a/b#3"] });
    const { status, body } = await w.teams();
    expect([status, linearTeamsSchema.parse(body)]).toEqual([200, {
      workspace: "example",
      teams: [{ id: APP.id, prefix: "APP", name: "App team" }, { id: ENG.id, prefix: "ENG", name: "Engineering" }],
      repos: ["a/b", "o/zeta", "owner/mapped"],
    }]);
  });

  it("leaves out only the repos of a file that cannot be read", async () => {
    const w = await world({ config: CONNECTED, tracks: ["o/r#1"] });
    const tracks = await readFile(tracksFile(w.paths.configDir), "utf8");
    const teams = [{ prefix: "APP" }, { prefix: "ENG" }];
    await writeFile(tracksFile(w.paths.configDir), "{");
    expect(await w.teams()).toMatchObject({ status: 200, body: { teams, repos: ["owner/app"] } });
    await writeFile(tracksFile(w.paths.configDir), tracks);
    await writeFile(w.paths.configFile, "{");
    expect(await w.teams()).toMatchObject({ status: 200, body: { teams, repos: ["o/r"] } });
  });
});

const failure = (status: number) => () => Response.json({}, { status });
const UNREAD: Array<[string, Options, string]> = [
  ["no key", { key: null }, "No Linear API key is set. Set it"],
  ["a key Linear refuses", { linear: { answer: failure(401) } }, "Linear HTTP 401: check the key's access"],
  ["a used-up rate limit", { linear: { answer: failure(429) } }, "rate limit is used up; try again later"],
  ["no answer", { linear: { answer: () => { throw new TypeError(`fetch failed ${KEY}`); } } }, "Could not reach Linear. Try again"],
];

it.each(UNREAD)("with %s, answers the teams and a connect's plan with 409 and what to do, and still plans a disconnect", async (_, options, says) => {
  const w = await world({ ...options, config: CONNECTED });
  const before = await w.bytes();
  for (const refused of [await w.teams(), await w.plan(ASK)]) expect([refused.status, refused.body.error]).toEqual([409, expect.stringContaining(says)]);
  w.linearFetch.mockClear();
  expect(await w.plan({ action: "linear-disconnect" })).toEqual({ status: 200, body: { changes: true, seen: { tracker: "linear", linear: MAPPING, stops: [] } } });
  expect(w.linearFetch).not.toHaveBeenCalled();
  expect(await w.bytes()).toEqual(before);
});

describe("POST /admin/linear-plan", () => {
  it("answers what a connect would change, replace and stop, and changes nothing", async () => {
    const saved = { ...MAPPING, prefix: "ENG", team: ENG.id };
    const w = await world({ config: { providers: { tracker: "linear", linear: saved } }, tracks: [OWN, ELSEWHERE, "linear:example:owner/app:ENG-2", "o/r#1"] });
    await writeFile(w.settingsLog, "an old line\n");
    const before = await w.bytes();
    const answer = await w.plan(ASK);
    expect(answer).toEqual({
      status: 200,
      body: { mapping: MAPPING, teamName: "App team", replaces: true, changes: true, seen: { tracker: "linear", linear: saved, stops: [ELSEWHERE, "linear:example:owner/app:ENG-2"] } },
    });
    linearPlanSchema.parse(answer.body);
    expect(await w.plan({ action: "linear-disconnect" })).toMatchObject({ status: 200, body: { changes: true } });
    expect(await w.bytes()).toEqual(before);
    expect(await w.activity()).toEqual([]);
  });

  it("answers null for the stops when the tracks cannot be read, and that can be signed and saved", async () => {
    const w = await world();
    await writeFile(tracksFile(w.paths.configDir), "{");
    const action = await w.planned(ASK);
    expect(action).toEqual({ ...CONNECT, seen: { ...FRESH, stops: null } });
    expect((await w.save(action)).status).toBe(200);
  });

  it("refuses a team the key cannot read and a repo that is no owner/repo with 400, without what was typed", async () => {
    const w = await world();
    for (const typed of [{ team: "zz-typed", repo: "owner/app" }, { team: "app", repo: "zz-typed" }]) {
      const refused = await w.plan({ action: "linear-connect", ...typed });
      expect([refused.status, refused.body.error]).toEqual([400, expect.stringContaining("Nothing was changed.")]);
      expect(refused.body.error).not.toContain("zz-typed");
    }
  });

  it("repeats nothing of a body that does not fit, and names the commands", async () => {
    const w = await world();
    const bodies = [
      { action: "linear-connect", team: "app" }, { action: "linear-connect", team: "", repo: "owner/app" }, { action: "linear-connect", team: "app", repo: ["zz"] }, { action: "linear-disconnect", team: "zz" },
      { ...ASK, zz: 1 }, { action: "zz" }, "zz", { ...ASK, team: "z".repeat(301) }, { ...ASK, repo: "z".repeat(301) },
    ];
    for (const body of bodies) {
      const refused = await w.plan(body);
      expect([refused.status, refused.body.error], JSON.stringify(body).slice(0, 80)).toEqual([400, expect.stringMatching(COMMANDS)]);
      expect(refused.body.error).not.toContain("zz");
    }
    // At the bound it is a team like any other.
    expect((await w.plan({ ...ASK, team: "z".repeat(300) })).body.error).toContain("no team with the prefix or id given");
    expect(w.linearFetch).toHaveBeenCalledTimes(1);
  });

  it.each([["linear-connect", {}, ASK], ["linear-disconnect", CONNECTED, { action: "linear-disconnect" }]] as const)("refuses a %s that stops 501 tracks, and one that stops 500 can be saved", async (_, config, body) => {
    const w = await world({ config });
    await manyTracks(w, 501);
    expect(await w.plan(body)).toEqual({ status: 409, body: { error: expect.stringMatching(COMMANDS) } });
    await manyTracks(w, 500);
    const action = await w.planned(body);
    expect(action.seen.stops).toHaveLength(500);
    expect((await w.save(action)).status).toBe(200);
  });

  it("answers a plan that changes nothing, however many tracks are registered", async () => {
    const w = await world();
    await manyTracks(w, 501);
    const { status, body } = await w.plan({ action: "linear-disconnect" });
    expect([status, body.changes, body.seen.stops.length]).toEqual([200, false, 501]);
    linearPlanSchema.parse(body);
  });
});

describe("POST /admin/linear-connection", () => {
  it("connects with one write, a line for each setting that changed, and one activity line", async () => {
    const w = await world({ config: { maxWorkingSessions: 3 } });
    const action = await w.planned(ASK);
    expect(action).toEqual(CONNECT);
    const before = renames.config;
    const answer = await w.save(action);
    expect([answer.status, linearConnectionResultSchema.parse(answer.body)]).toEqual([200, { command: "klyro linear connect APP owner/app" }]);
    expect(renames.config - before).toBe(1);
    expect(await w.config()).toEqual({ maxWorkingSessions: 3, ...CONNECTED });
    expect((await w.settingsLines()).map(({ by, change }) => [by, change])).toEqual([
      ["page", { setting: "providers.linear", before: null, after: MAPPING }],
      ["page", { setting: "providers.tracker", before: "github", after: "linear" }],
    ]);
    // The whole line: nothing else of the body is in it.
    expect(await w.activity()).toEqual([{ at: expect.any(String), actor: { client: "local-browser", device: null }, signed: true, action: "postLinearConnection", subject: "linear-connect", ok: true }]);
  });

  it("disconnects, keeps the mapping and the key, and asks Linear nothing", async () => {
    const w = await world({ config: CONNECTED, tracks: [OWN] });
    const action = await w.planned({ action: "linear-disconnect" });
    expect(action).toEqual({ id: "linear-disconnect", seen: { tracker: "linear", linear: MAPPING, stops: [OWN] } });
    expect(await w.save(action)).toEqual({ status: 200, body: { command: "klyro linear disconnect" } });
    expect(await w.config()).toEqual({ providers: { tracker: "github", linear: MAPPING } });
    expect((await w.bytes())[2]).toBe(KEY);
    expect(w.linearFetch).not.toHaveBeenCalled();
    expect((await w.activity()).map(({ subject }) => subject)).toEqual(["linear-disconnect"]);
  });

  it("makes the change and warns when only settings.log cannot be written", async () => {
    const w = await world();
    await mkdir(w.settingsLog);
    expect(await w.save(CONNECT)).toEqual({ status: 200, body: { command: "klyro linear connect APP owner/app", warning: expect.stringMatching(/^The change is made, but settings\.log has no line for it: /) } });
    expect(await w.config()).toEqual(CONNECTED);
  });

  it("answers 500 when config.json cannot be written, changes neither setting and says in the activity log that it failed", async () => {
    const w = await world({ config: { maxWorkingSessions: 3 } });
    const before = await w.bytes();
    renames.fails = true;
    expect(await w.save(CONNECT)).toMatchObject({ status: 500, body: { error: expect.stringContaining("no space left") } });
    expect(await w.bytes()).toEqual(before);
    expect((await w.activity()).map(({ subject, ok }) => [subject, ok])).toEqual([["linear-connect", false]]);
  });

  /** Refused before Linear is asked, with nothing written. */
  const untouched = async (w: World, before: readonly string[]) => {
    expect(w.linearFetch).not.toHaveBeenCalled();
    expect(await w.bytes()).toEqual(before);
    expect(await w.activity()).toEqual([]);
  };

  it("refuses with no passkey registered", async () => {
    const w = await world({ passkey: false });
    const before = await w.bytes();
    for (const action of [CONNECT, DISCONNECT]) expect(await w.send({ action })).toEqual({ status: 409, body: { error: expect.stringContaining("needs your passkey") } });
    await untouched(w, before);
  });

  it("refuses no assertion, and one for another team, repo, action or anything else the owner saw", async () => {
    const w = await world();
    const before = await w.bytes();
    const others: LinearConnectionAction[] = [
      { ...CONNECT, mapping: { ...MAPPING, team: ENG.id } },
      { ...CONNECT, mapping: { ...MAPPING, repo: "owner/other" } },
      { ...CONNECT, seen: { ...FRESH, tracker: "linear" } },
      { ...CONNECT, seen: { ...FRESH, linear: MAPPING } },
      { ...CONNECT, seen: { ...FRESH, stops: [OWN] } },
      { ...CONNECT, seen: { ...FRESH, stops: null } },
      DISCONNECT,
    ];
    for (const action of [CONNECT, DISCONNECT]) expect((await w.send({ action })).status, action.id).toBe(403);
    for (const signed of others) expect((await w.send({ action: CONNECT, assertion: await w.sign(signed) })).status, JSON.stringify(signed)).toBe(403);
    expect((await w.send({ action: DISCONNECT, assertion: await w.sign({ ...DISCONNECT, seen: { ...FRESH, stops: [OWN] } }) })).status).toBe(403);
    await untouched(w, before);
  });

  it("refuses when the passkey goes between the two looks", async () => {
    const w = await world();
    const before = await w.bytes();
    for (const action of [CONNECT, DISCONNECT]) {
      const assertion = await w.sign(action);
      const looks = vi.spyOn(w.signer, "registered").mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect(await w.send({ action, assertion })).toEqual({ status: 409, body: { error: expect.stringContaining("it is gone") } });
      expect(looks).toHaveBeenCalledTimes(2);
      looks.mockRestore();
    }
    await untouched(w, before);
  });

  const other = { ...MAPPING, repo: "owner/other" };
  const CHANGES: Array<[string, (w: World) => unknown]> = [
    ["the team's prefix", (w) => (w.linear.teams = [{ ...APP, key: "NEW" }])],
    ["the workspace's URL name", (w) => (w.linear.workspace = "renamed")],
    ["the tracker", (w) => w.setConfig({ providers: { tracker: "linear", linear: other } })],
    ["the saved mapping", (w) => w.setConfig({ providers: { linear: MAPPING } })],
    ["a track that would stop", (w) => w.track(ELSEWHERE)],
  ];
  it.each([
    ...CHANGES.map(([what, change]) => ["connect", what, ASK, change] as const),
    // A disconnect asks Linear nothing, so only the last three count for it.
    ...CHANGES.slice(2).map(([what, change]) => ["disconnect", what, { action: "linear-disconnect" }, change] as const),
  ])("refuses a signed %s once %s is another than at the plan", async (_, _what, body, change) => {
    const w = await world({ config: { providers: { linear: other } } });
    const action = await w.planned(body);
    const assertion = await w.sign(action);
    await change(w);
    const before = await w.bytes();
    expect(await w.send({ action, assertion })).toEqual({ status: 409, body: { error: expect.stringContaining("Test it again") } });
    expect(await w.bytes()).toEqual(before);
    expect(await w.activity()).toEqual([]);
  });

  it("refuses with 400 a team the key can no longer read", async () => {
    const w = await world();
    const action = await w.planned(ASK);
    const before = await w.bytes();
    w.linear.teams = [ENG];
    expect(await w.save(action)).toEqual({ status: 400, body: { error: expect.stringContaining("no team with the prefix or id given") } });
    expect(await w.bytes()).toEqual(before);
  });

  it("repeats nothing of a body that does not fit, and names the commands", async () => {
    const w = await world();
    const bodies = [
      { action: { ...CONNECT, zz: 1 } }, { action: { ...CONNECT, mapping: { ...MAPPING, repo: "zz" } } }, { action: { ...CONNECT, seen: { ...FRESH, tracker: "zz" } } }, { action: { id: "zz" } }, "zz",
      { action: { ...CONNECT, seen: { ...FRESH, stops: Array.from({ length: 501 }, () => OWN) } } }, { action: { ...CONNECT, seen: { ...FRESH, stops: ["z".repeat(301)] } } }, { action: CONNECT, assertion: "zz" },
    ];
    for (const body of bodies) {
      const refused = await w.send(body);
      expect([refused.status, refused.body.error], JSON.stringify(body).slice(0, 80)).toEqual([400, expect.stringMatching(COMMANDS)]);
      expect(refused.body.error).not.toContain("zz");
    }
  });
});

it("serves none of the three over Tailscale, with remote.full off and on", async () => {
  const w = await world();
  const before = await w.bytes();
  for (const side of ["remote", "remote-full"] as const) {
    const answers = [await w.teams(side), await w.plan(ASK, side), await w.send({ action: CONNECT, assertion: await w.sign(CONNECT) }, side)];
    for (const answer of answers) expect(answer, side).toEqual({ status: 403, body: { error: expect.stringContaining("not served over Tailscale") } });
  }
  expect(w.linearFetch).not.toHaveBeenCalled();
  expect(await w.bytes()).toEqual(before);
});

it("escapes control characters and right-to-left marks in what Linear answers", async () => {
  const w = await world({ linear: { workspace: "ex\u001bample", teams: [{ ...APP, key: "A\u202eP", name: "two\nlines\u200f" }] } });
  expect(await w.teams()).toMatchObject({ status: 200, body: { workspace: "ex\\u001bample", teams: [{ prefix: "A\\u202eP", name: "two\\u000alines\\u200f" }] } });
  // The refusal lists the prefixes the key can read.
  expect((await w.plan(ASK)).body.error).toContain("A\\u202eP");
  w.linear.workspace = "example";
  w.linear.teams = [{ ...APP, name: "two\nlines\u200f" }];
  expect((await w.plan(ASK)).body.teamName).toBe("two\\u000alines\\u200f");
});

it("has the key in no answer, error, log or activity line, whatever fails and wherever it is typed", async () => {
  const printed: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((text) => {
      printed.push(String(text));
      return true;
    });
  }
  for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args) => void printed.push(args.map(String).join(" ")));
  const worlds = await Promise.all([
    world(),
    world({ config: "{" }),
    world({ key: `${KEY}\n${KEY}` }),
    ...[401, 429, 500].map((status) => world({ linear: { answer: () => new Response(KEY, { status }) } })),
    world({ linear: { answer: () => { throw new TypeError(`fetch failed ${KEY}`); } } }),
    world({ linear: { answer: () => Response.json({ data: { [KEY]: KEY } }) } }),
  ]);
  for (const w of worlds) {
    await w.teams();
    for (const typed of [{ team: KEY }, { repo: KEY }, { [KEY]: KEY }, {}]) await w.plan({ ...ASK, ...typed });
    await w.send({ action: { ...CONNECT, mapping: { ...MAPPING, team: KEY, repo: KEY } } });
    await w.save(CONNECT);
    await w.save({ id: "linear-disconnect", seen: { tracker: "linear", linear: MAPPING, stops: [] } });
  }
  vi.restoreAllMocks();
  expect((await worlds[0]?.activity())?.map(({ ok }) => ok)).toEqual([true, true]);
  const texts = [...printed, ...worlds.flatMap((w) => [...w.logged, ...w.said])];
  for (const { paths } of worlds) {
    for (const dir of [paths.configDir, paths.stateDir, paths.cacheDir]) {
      for (const entry of await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])) {
        texts.push(entry.name);
        if (entry.isFile() && entry.name !== "linear.key") texts.push(await readFile(join(entry.parentPath, entry.name), "utf8"));
      }
    }
  }
  const all = texts.join("\n");
  for (const form of [KEY, Buffer.from(KEY).toString("base64").slice(0, 16), encodeURIComponent(KEY)]) expect(all.includes(form), form).toBe(false);
});
