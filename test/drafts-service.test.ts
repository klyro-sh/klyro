/** Reading, checking, approving and sending back a draft: the routes, the event and the command (klyro-sh/klyro#842). */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { activityLog, type ContextDeps, draftsService, feedWatch, identityStore } from "../src/context.js";
import { DRAFT_APPROVAL_NEEDS_PASSKEY, DRAFT_APPROVAL_PASSKEY_UNREADABLE, PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { RemoteKeyStore } from "../src/decisions/remote-keys.js";
import type { DraftAuthor, DraftContent } from "../src/drafts/model.js";
import { DraftsService } from "../src/drafts/service.js";
import { DraftStore } from "../src/drafts/store.js";
import { EventBus } from "../src/events/bus.js";
import type { Runner } from "../src/exec.js";
import { DRAFT_OWNER_ONLY } from "../src/owner-only.js";
import { remoteKeysFile } from "../src/paths.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { API_PREFIX, API_ROUTES, type ServerSide } from "../src/web/api.js";
import { LiveFeed } from "../src/web/feed.js";
import { draftChallengeSchema, draftChecksSchema, draftViewSchema } from "../src/web/schemas-drafts.js";
import { dispatch, fullRemoteHandlers, type Handling, localhostHandlers, recordingOf } from "../src/web/server.js";
import type { SignInPage } from "../src/web/signin.js";
import { FakeClock, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const ORIGIN = "http://localhost:6767";
const TAILNET = "https://mac.tail1234.ts.net:8443";
const SESSION: DraftAuthor = { kind: "session", session: "klyro-author-1" };
const MARKER = "MARKER-5150";
const NONE = "0".repeat(64);
const UNKNOWN = "dr-ffffffff";

const content = (title: string): DraftContent => ({
  title, objective: `${MARKER} objective`, background: "", approach: "", requirements: [], nonGoals: [], assumptions: [], repositories: [], references: [], decisions: [], risks: [], openQuestions: [], evidence: [], tickets: [],
});

interface Answer {
  readonly status: number;
  readonly body: Record<string, any>;
}

/** The page's handlers over a state of its own, through `dispatch` with no port, so the suite runs in a worker's sandbox and in `klyro prove`. */
async function world({ passkey = true } = {}) {
  const paths = await tempPaths();
  for (const dir of [paths.configDir, paths.stateDir]) await mkdir(dir, { recursive: true });
  await writeFile(paths.configFile, "{}");
  const clock = new FakeClock();
  const scans: string[] = [];
  /** What gitleaks waits for before it answers. */
  const gate = { open: Promise.resolve() };
  const run: Runner = async (program, _args, options = {}) => {
    if (program !== "gitleaks") return { code: 127, stdout: "", stderr: "not found" };
    scans.push(program);
    await gate.open;
    // Klyro's own line, the last, proves that gitleaks looked.
    return { code: 0, stdout: JSON.stringify([{ RuleID: "github-pat", File: "", StartLine: (options.input ?? "").split("\n").length }]), stderr: "" };
  };
  const deps: ContextDeps = { env: {}, paths, run, clock };
  const store = new DraftStore({ stateDir: paths.stateDir, clock });
  const passkeyPath = join(paths.stateDir, "passkey.json");
  const passkeys = new PasskeyStore(passkeyPath);
  const signer = new Signer({ passkeys, clock, origin: ORIGIN });
  const mac = new SoftAuthenticator(ORIGIN);
  if (passkey) await signer.register(mac.register(await signer.registrationOptions()) as never);
  const page = { origin: ORIGIN, onHost: () => true, peer: () => undefined, kind: "local-browser", passkey: async () => undefined, recovery: "" } as SignInPage;
  const logged: string[] = [];
  const handling = {
    signer, passkeys, clock, page, port: 6767, drafts: draftsService(deps), identity: identityStore(deps),
    signInConfig: { signInOn: async () => false }, activity: activityLog(deps), log: (line: string) => void logged.push(line),
  } as unknown as Handling;
  const remote = new Signer({ remoteKeys: new RemoteKeyStore(remoteKeysFile(paths.stateDir), clock), clock, origin: TAILNET });
  const refusals: string[] = [];
  const call = async (method: "GET" | "POST", path: string, body?: unknown, side: ServerSide = "local", drafts = handling.drafts): Promise<Answer> => {
    const text = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = Object.assign(Readable.from(text), { method, url: path, headers: { origin: ORIGIN, "content-type": "application/json", "x-klyro": "1" } }) as unknown as IncomingMessage;
    let status = 0;
    let said = "";
    const res = {
      writeHead: (code: number) => {
        status = code;
        return res;
      },
      end: (chunk?: unknown) => void (said += String(chunk ?? "")),
    };
    const own = { ...handling, drafts } as Handling;
    const handlers = side === "local" ? localhostHandlers(own) : fullRemoteHandlers(own, remote);
    try {
      await dispatch(req, res as unknown as ServerResponse, new URL(`${API_PREFIX}${path}`, ORIGIN), handlers, side, recordingOf(own, page));
    } catch (error) {
      // As startInboxServer answers an error dispatch does not know.
      status = 500;
      said = JSON.stringify({ error: (error as Error).message });
    }
    if (status !== 200) refusals.push(said);
    return { status, body: JSON.parse(said) as Record<string, any> };
  };
  const get = (id: string, side?: ServerSide) => call("GET", `/drafts/${id}`, undefined, side);
  const post = (path: string, body: unknown, side?: ServerSide) => call("POST", `/drafts/${path}`, body, side);
  const inReview = async (title = "title 1") => {
    const { draft, revision } = await store.create(content(title), { author: SESSION, summary: `${MARKER} first` });
    await store.toReview(draft.id, { by: SESSION, hash: revision.hash });
    return { id: draft.id, hash: revision.hash };
  };
  const revise = async (id: string, base: number, title: string) => (await store.revise(id, { base, content: content(title), author: SESSION, summary: "a change" })).revision;
  /** The body of an approval, signed over the challenge the route gave. */
  const signed = async (id: string, hash: string) => {
    const { status, body } = await post(`${id}/approve/challenge`, { hash });
    expect(status, JSON.stringify(body)).toBe(200);
    const { options, content: over } = draftChallengeSchema.parse(body);
    expect(over.draft).toBe(id);
    return { revision: over.revision, hash: over.hash, at: over.at, assertion: mac.sign(options as { challenge: string }) };
  };
  const files = async () => {
    const all: Record<string, string> = {};
    for (const entry of await readdir(join(paths.stateDir, "drafts"), { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isFile()) all[path] = await readFile(path, "utf8");
    }
    return all;
  };
  /** A call that is refused, with every file of the drafts as it was. */
  const refused = async (work: () => Promise<Answer>): Promise<[number, string]> => {
    const before = await files();
    const { status, body } = await work();
    expect(await files()).toEqual(before);
    return [status, String(body.error)];
  };
  const revisionFile = (id: string, number: number) => join(paths.stateDir, "drafts", id, "revisions", `${number}.json`);
  const activity = async () => (await readFile(join(paths.stateDir, "activity-log.jsonl"), "utf8").catch(() => "")).split("\n").filter((l) => l !== "");
  const lines = async () => (await activity()).map((l) => JSON.parse(l) as Record<string, unknown>).map(({ action, subject, signed: s, ok }) => [action, subject, s, ok]);
  return { deps, paths, clock, store, passkeys, passkeyPath, signer, mac, scans, gate, logged, refusals, call, get, post, inReview, revise, signed, files, refused, revisionFile, activity, lines };
}

describe("approving a draft over the routes", () => {
  it("approves with the Mac's passkey, says that it counts, and leaves one signed line", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    const before = await w.get(id);
    expect([before.status, before.body.approval]).toEqual([200, undefined]);
    const answer = await w.post(`${id}/approve`, await w.signed(id, hash));
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const view = draftViewSchema.parse(answer.body);
    expect(view).toMatchObject({ id, state: "approved", revision: { number: 1, hash, author: SESSION, content: content("title 1") }, approval: { revision: 1, hash, counts: true, changes: [] } });
    expect(view.approval).not.toHaveProperty("why");
    expect((await w.get(id)).body).toEqual(answer.body);
    expect(await w.lines()).toEqual([["postDraftApprove", `${id} revision 1`, true, true]]);
  });

  it("refuses with 403 a missing, borrowed or used signature, and writes nothing", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    const other = await w.inReview("another");
    const good = await w.signed(id, hash);
    const elsewhere = await w.signed(other.id, other.hash);
    const action = w.mac.sign((await w.signer.actionOptions({ kind: "admin", action: { id: "remote-off" } } as never)) as { challenge: string });
    const { assertion: _assertion, ...unsigned } = good;
    const cases: Array<[string, unknown]> = [
      ["none", unsigned],
      ["another draft's", { ...good, assertion: elsewhere.assertion }],
      ["another revision", { ...(await w.signed(id, hash)), revision: 2 }],
      ["another time", { ...(await w.signed(id, hash)), at: "2020-01-01T00:00:00.000Z" }],
      ["another kind of challenge", { ...good, assertion: action }],
    ];
    for (const [name, body] of cases) expect((await w.refused(() => w.post(`${id}/approve`, body)))[0], name).toBe(403);
    // Spent on a refused call, and then sent with exactly the content it was signed for.
    const used = await w.signed(id, hash);
    expect((await w.refused(() => w.post(`${id}/approve`, { ...used, revision: 2 })))[0]).toBe(403);
    expect(await w.refused(() => w.post(`${id}/approve`, used))).toEqual([403, expect.stringContaining("already used")]);
  });

  it("answers 409 on both routes without a passkey, and with one that cannot be read", async () => {
    const none = await world({ passkey: false });
    const broken = await world();
    await writeFile(broken.passkeyPath, "not json");
    for (const [w, message] of [[none, DRAFT_APPROVAL_NEEDS_PASSKEY], [broken, DRAFT_APPROVAL_PASSKEY_UNREADABLE]] as const) {
      const { id, hash } = await w.inReview();
      expect(await w.refused(() => w.post(`${id}/approve/challenge`, { hash }))).toEqual([409, message]);
      expect(await w.refused(() => w.post(`${id}/approve`, { revision: 1, hash, at: "2026-12-27T00:00:00.000Z" }))).toEqual([409, message]);
    }
  });

  it("refuses the old revision once a newer one is written, and then shows what changed", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    const stale = await w.signed(id, hash);
    await w.post(`${id}/approve`, await w.signed(id, hash));
    const second = await w.revise(id, 1, "title 2");
    for (const [path, body] of [["approve/challenge", { hash }], ["approve", stale]] as const) {
      const [status, error] = await w.refused(() => w.post(`${id}/${path}`, body));
      expect([status, error], path).toEqual([409, expect.stringContaining("is not in review")]);
    }
    await w.store.toReview(id, { by: SESSION, hash: second.hash });
    for (const [path, body] of [["approve/challenge", { hash }], ["approve", stale]] as const) {
      const [status, error] = await w.refused(() => w.post(`${id}/${path}`, body));
      expect([status, error], path).toEqual([409, expect.stringContaining("which is 2;")]);
    }
    const { approval } = draftViewSchema.parse((await w.get(id)).body);
    expect(approval).toMatchObject({ revision: 1, counts: false, why: expect.any(String) });
    expect(approval?.changes?.join("\n")).toContain("title 2");
  });
});

describe("sending a draft back", () => {
  it("returns it with the reason, and refuses every other state, revision and reason", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    const good = { revision: 1, hash, reason: `${MARKER} reason` };
    for (const [name, body] of [["revision", { ...good, revision: 2 }], ["hash", { ...good, hash: NONE }]] as const) expect((await w.refused(() => w.post(`${id}/return`, body)))[0], name).toBe(409);
    for (const reason of ["", " \n", MARKER.repeat(400)]) expect((await w.refused(() => w.post(`${id}/return`, { ...good, reason })))[0]).toBe(400);
    const answer = await w.post(`${id}/return`, good);
    expect([answer.status, draftViewSchema.parse(answer.body).state]).toEqual([200, "draft"]);
    expect((await w.store.get(id)).returns).toMatchObject([{ revision: 1, hash, reason: `${MARKER} reason` }]);
    expect((await w.refused(() => w.post(`${id}/return`, good)))[0]).toBe(409);
    expect(await w.lines()).toContainEqual(["postDraftReturn", `${id} revision 1`, false, true]);
    expect([...w.refusals, ...w.logged, ...(await w.activity())].join("\n")).not.toContain(MARKER);
  });

  it("refuses a damaged newest revision before it writes", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    await writeFile(w.revisionFile(id, 1), `{"summary":"${MARKER}"}`);
    const [status, error] = await w.refused(() => w.post(`${id}/return`, { revision: 1, hash, reason: "no" }));
    expect(status).toBe(409);
    expect(error).not.toContain(MARKER);
  });

  it("answers 500, never a refusal, when the draft was sent back and cannot be read again", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    vi.spyOn(DraftsService.prototype, "view").mockRejectedValueOnce(new Error("gone"));
    const answer = await w.post(`${id}/return`, { revision: 1, hash, reason: `${MARKER} reason` });
    expect([answer.status, answer.body.error]).toEqual([500, expect.stringContaining("was sent back")]);
    expect(JSON.stringify(answer.body)).not.toContain(MARKER);
    expect((await w.store.get(id)).state).toBe("draft");
  });
});

describe("reading a draft", () => {
  it("never mixes two revisions, and gives up on one that keeps changing", async () => {
    const w = await world();
    const { id } = await w.inReview();
    const { draft: other } = await w.store.create(content("other"), { author: SESSION, summary: "first" });
    const service = draftsService(w.deps);
    const real = DraftStore.prototype.revision;
    const spy = vi.spyOn(DraftStore.prototype, "revision");
    spy.mockImplementationOnce(async function (this: DraftStore, ...args) {
      const read = await real.apply(this, args);
      await w.revise(id, 1, "title 2");
      return read;
    });
    const view = await service.view(id);
    expect([view.state, view.revision.number, view.revision.content.title]).toEqual(["draft", 2, "title 2"]);
    let base = 1;
    spy.mockImplementation(async function (this: DraftStore, ...args) {
      const read = await real.apply(this, args);
      await w.revise(other.id, base, `title ${++base}`);
      return read;
    });
    await expect(service.view(other.id)).rejects.toThrow("try again");
    expect(base).toBe(4);
  });

  it("answers 404 on every route for an unknown draft and for what is no draft id", async () => {
    const w = await world();
    await w.inReview();
    const bodies: Record<string, unknown> = {
      postDraftApproveChallenge: { hash: NONE },
      postDraftApprove: { revision: 1, hash: NONE, at: "2026-12-27T00:00:00.000Z", assertion: {} },
      postDraftReturn: { revision: 1, hash: NONE, reason: "no" },
      postDraftChangeSettle: { number: 1 },
    };
    for (const route of API_ROUTES.filter((r) => r.path.startsWith("/drafts"))) {
      for (const id of [UNKNOWN, "../x", "..%2Fx", "dr-1", "DR-0A1B2C3D"]) {
        const [status] = await w.refused(() => w.call(route.method, route.path.replace("{id}", id), bodies[route.id]));
        expect(status, `${route.id} ${id}`).toBe(404);
      }
    }
    expect(await w.lines()).toEqual([]);
  });

  it("shares one run between two checks at once, and keeps nothing for a third", async () => {
    const w = await world();
    const { draft: { id }, revision: { hash } } = await w.store.create({ ...content("title 1"), repositories: ["o/app"] }, { author: SESSION, summary: "first" });
    let open = () => {};
    w.gate.open = new Promise((resolve) => (open = resolve));
    const both = [w.call("GET", `/drafts/${id}/checks`), w.call("GET", `/drafts/${id}/checks`)];
    await vi.waitFor(() => expect(w.scans).toHaveLength(1));
    open();
    const [first, second] = await Promise.all(both);
    expect(first?.status, JSON.stringify(first?.body)).toBe(200);
    expect(draftChecksSchema.parse(first?.body)).toMatchObject({ draft: id, number: 1, hash });
    expect(second).toEqual(first);
    // The draft has no ticket and an empty background, and its one repository cannot be asked about: gh answers 127.
    const rules = (list: string) => (first?.body[list] as Array<{ rule: string }>).map((p) => p.rule);
    expect(rules("errors")).toContain("required");
    expect(rules("notRun")).toContain("access");
    expect(rules("warnings")).toEqual(expect.arrayContaining(["empty", "unused-repository"]));
    expect(w.scans).toHaveLength(1);
    await w.call("GET", `/drafts/${id}/checks`);
    expect(w.scans).toHaveLength(2);
    expect(await w.lines()).toEqual([]);
  });
});

describe("the texts of a draft", () => {
  it("are in no refusal of any route, no activity line and no line of the server's log", async () => {
    const w = await world();
    const at = "2026-12-27T00:00:00.000Z";
    const reason = `${MARKER} reason`;
    const calls = (id: string, hash: string) => [
      ["GET", `/drafts/${id}`, undefined],
      ["GET", `/drafts/${id}/checks`, undefined],
      ["POST", `/drafts/${id}/approve/challenge`, { hash }],
      ["POST", `/drafts/${id}/approve`, { revision: 1, hash, at, assertion: {} }],
      ["POST", `/drafts/${id}/return`, { revision: 1, hash, reason }],
    ] as const;
    /** The statuses of all five; every refusal joins `w.refusals`. */
    const all = async (id: string, hash: string) => {
      const statuses = [];
      for (const [method, path, body] of calls(id, hash)) statuses.push((await w.call(method, path, body)).status);
      return statuses;
    };
    const { id, hash } = await w.inReview(`${MARKER} title`);
    // Not the newest hash; then no signature, and a body the schema refuses.
    expect((await all(id, NONE)).slice(2)).toEqual([409, 409, 409]);
    expect((await w.post(`${id}/approve`, { revision: 1, hash, at, assertion: {} })).status).toBe(403);
    expect((await w.post(`${id}/return`, { revision: 1, hash, reason: MARKER.repeat(400) })).status).toBe(400);
    // Accepted, so that the log has its lines.
    expect((await w.post(`${id}/approve`, await w.signed(id, hash))).status).toBe(200);
    const sent = await w.inReview(`${MARKER} sent back`);
    expect((await w.post(`${sent.id}/return`, { revision: 1, hash: sent.hash, reason })).status).toBe(200);
    // In the state draft, then a file that parses and breaks the schema, then one that does not parse.
    expect((await all(sent.id, sent.hash)).slice(2)).toEqual([409, 409, 409]);
    const damaged = await w.inReview(`${MARKER} damaged`);
    const file = w.revisionFile(damaged.id, 1);
    const whole = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    for (const text of [JSON.stringify({ ...whole, [MARKER]: MARKER, summary: `${MARKER}\n` }), `{"title": ${MARKER}`]) {
      await writeFile(file, text);
      expect(await all(damaged.id, damaged.hash)).toEqual([409, 409, 409, 409, 409]);
    }
    expect(w.refusals.length).toBeGreaterThan(15);
    expect(await w.lines()).toHaveLength(2);
    expect([...w.refusals, ...w.logged, ...(await w.activity())].join("\n")).not.toContain(MARKER);
  });
});

describe("over Tailscale", () => {
  it("serves none of the routes with remote.full off, and all but the approval with it on", async () => {
    const w = await world();
    const { id, hash } = await w.inReview();
    const calls = [
      (side: ServerSide) => w.call("GET", `/drafts/${id}`, undefined, side),
      (side: ServerSide) => w.call("GET", `/drafts/${id}/checks`, undefined, side),
      (side: ServerSide) => w.call("POST", `/drafts/${id}/approve/challenge`, { hash }, side),
      (side: ServerSide) => w.call("POST", `/drafts/${id}/approve`, { revision: 1, hash, at: "2026-12-27T00:00:00.000Z", assertion: {} }, side),
      (side: ServerSide) => w.call("POST", `/drafts/${id}/return`, { revision: 1, hash, reason: "no" }, side),
    ];
    for (const next of calls) expect(await w.refused(() => next("remote"))).toEqual([403, expect.stringContaining("not served over Tailscale")]);
    const answers = [];
    for (const next of calls) answers.push(await next("remote-full"));
    expect(answers.map((a) => a.status)).toEqual([200, 200, 403, 403, 200]);
    for (const answer of answers.slice(2, 4)) expect(answer.body.error).toContain("localhost");
    const bare = await world({ passkey: false });
    const made = await bare.inReview();
    expect((await bare.post(`${made.id}/approve/challenge`, { hash: made.hash }, "remote-full")).status).toBe(403);
  });

  it("opens none of the routes to the mobile app's token", () => {
    const drafts = API_ROUTES.filter((r) => r.path.startsWith("/drafts"));
    expect(drafts.map((r) => [r.remote, r.appScope])).toEqual(drafts.map(() => ["local-only", undefined]));
  });
});

describe("the drafts event", () => {
  it("tells a listener of a revision, a review, an approval and a return, with no text, and of no read", async () => {
    const w = await world();
    const registry = new TrackRegistry(join(w.paths.configDir, "tracks.json"));
    const feed = new LiveFeed({ store: new DecisionStore({ dir: join(w.paths.stateDir, "decisions"), clock: w.clock }), registry, events: new EventBus({ dir: join(w.paths.stateDir, "events"), clock: w.clock, waitForChange: async () => {} }), clock: w.clock, every: () => () => {}, watch: feedWatch(w.deps).filter((g) => g.what === "drafts") });
    const { draft, revision } = await w.store.create(content("title 1"), { author: SESSION, summary: MARKER });
    const { id } = draft;
    let sent = "";
    const listeners: Array<() => void> = [];
    const req = Object.assign(Readable.from([]), { headers: {} });
    const res = { writeHead: () => res, write: (text: string) => ((sent += text), true), end: () => {}, on: (_: string, fn: () => void) => (listeners.push(fn), res), once: (_: string, fn: () => void) => (listeners.push(fn), res), off: () => res, flushHeaders: () => {} };
    const serving = feed.serve(req as never, res as never);
    await feed.poll();
    const events = () => sent.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5)) as Record<string, unknown>);
    /** How many events one step sends. */
    const after = async (step: () => Promise<unknown>) => {
      const before = events().length;
      await step();
      await feed.poll();
      return events().length - before;
    };
    const steps = [
      await after(() => w.store.toReview(id, { by: SESSION, hash: revision.hash })),
      await after(async () => w.post(`${id}/approve`, await w.signed(id, revision.hash))),
      await after(() => w.revise(id, 1, "title 2")),
      await after(async () => w.store.toReview(id, { by: SESSION, hash: (await w.store.revision(id)).hash })),
      await after(async () => w.post(`${id}/return`, { revision: 2, hash: (await w.store.revision(id)).hash, reason: MARKER })),
    ];
    expect(steps).toEqual([1, 1, 1, 1, 1]);
    expect(await after(async () => [await w.get(id), await w.call("GET", `/drafts/${id}/checks`)])).toBe(0);
    for (const event of events()) expect(event).toEqual({ type: "changed", what: "drafts", at: expect.any(String) });
    expect(sent).not.toContain(id);
    for (const fn of listeners) fn();
    req.emit("close");
    await serving;
  });
});

describe("klyro draft return", () => {
  async function klyro(w: Awaited<ReturnType<typeof world>>, env: Record<string, string>, ...argv: string[]) {
    let out = "";
    const program = buildProgram({ ...w.deps, env, out: (text: string) => void (out += text), err: () => {}, fail: () => {}, atTerminal: () => true } as never);
    await program.exitOverride().parseAsync(argv, { from: "user" });
    return out;
  }

  it("sends the newest revision back, and prints and logs no text of it", async () => {
    const w = await world();
    const { id } = await w.inReview();
    expect(await klyro(w, {}, "draft", "return", id, "--reason", `${MARKER} reason`)).toBe(`Sent draft ${id}, revision 1, back.\n`);
    expect(await w.store.get(id)).toMatchObject({ state: "draft", returns: [{ revision: 1, reason: `${MARKER} reason` }] });
    const line = (await w.activity()).join("\n");
    expect(line).toContain(id);
    expect(line).not.toContain(MARKER);
  });

  it("refuses in a session, before it reads a file", async () => {
    const w = await world();
    for (const env of [{ KLYRO_ROLE: "manager" }, { KLYRO_ROLE: "" }, { KLYRO_SESSION: "" }]) {
      await expect(klyro(w, env as unknown as Record<string, string>, "draft", "return", UNKNOWN, "--reason", "no")).rejects.toThrow(DRAFT_OWNER_ONLY);
    }
  });
});
