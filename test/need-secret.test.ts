/**
 * `klyro worker need-secret` (klyro-sh/klyro#332): a worker's request for a
 * secret, its decision and event, and the rule on its answer, over the owner's
 * signed environments and a secret store in memory.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { type ContextDeps, createInbox, eventBus } from "../src/context.js";
import { type Decision, parseDecision } from "../src/decisions/model.js";
import type { EnvironmentSecret } from "../src/environments/store.js";
import { EventBus } from "../src/events/bus.js";
import { guardBash } from "../src/plugin/hooks.js";
import { parseTicketRef } from "../src/refs.js";
import { type SessionRecord, SessionRegistry } from "../src/sessions/registry.js";
import { sampleDecision } from "./decision-fixtures.js";
import { content, entry, part, put } from "./egress-serve-fakes.js";
import { FakeSecretStore } from "./fake-secret-store.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { signedEnvironments } from "./signed-environments.js";

const SESSION = "klyro-worker-a";
const VALUE = "made-up-value-0001";
const WHY = "the import calls it";
const HOST = "api.example.com";
const TRACK = "acme/app#1";
const OPENAI = entry("openai", { hosts: [HOST] });

/** A store that fails a test when the code under test opens a value one by one. */
class Store extends FakeSecretStore {
  singles = 0;
  override async read(name: string): Promise<string | undefined> {
    this.singles += 1;
    return super.read(name);
  }
}

interface Options {
  readonly track?: string | null;
  readonly ticket?: string;
  readonly config?: Record<string, unknown>;
}

async function world({ track = TRACK, ticket = "acme/app#2", config = {} }: Options = {}) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ sessions: { network: config } }));
  const cwd = await tempDir();
  await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
    name: SESSION,
    role: "worker",
    ref: ticket,
    ...(track === null ? {} : { track }),
    cwd,
    worktree: { repoDir: "/r", path: cwd, branch: "klyro/2" },
    startedAt: "2026-12-10T12:00:00.000Z",
  } as SessionRecord);
  const owner = await signedEnvironments(paths);
  const store = new Store();
  const clock = new FakeClock();
  const deps: ContextDeps = { env: {}, paths, cwd, clock, run: fakeRunner(() => undefined).run, secretStore: store };
  const klyro = async (argv: readonly string[], env: Record<string, string> = {}): Promise<string> => {
    let out = "";
    const program = buildProgram({ ...deps, env, out: (text) => void (out += text), err: () => {}, fail: () => {}, interactive: async () => 0, stdin: async () => "" });
    program.exitOverride();
    for (const command of program.commands) for (const sub of command.commands) sub.exitOverride().configureOutput({ writeErr: () => {} });
    await program.parseAsync(["node", "klyro", ...argv]);
    return out;
  };
  const ask = (more: { name?: string; host?: string; why?: string; env?: Record<string, string> } = {}) =>
    klyro(["worker", "need-secret", more.name ?? "openai", "--host", more.host ?? HOST, "--why", more.why ?? WHY], { KLYRO_ROLE: "worker", KLYRO_SESSION: SESSION, KLYRO_REF: ticket, ...more.env });
  const { inbox } = await createInbox(deps);
  const events = async () => (await eventBus(deps).read(parseTicketRef(track ?? TRACK))).filter((e) => e.type === "secret-requested");
  const only = async (): Promise<Decision> => {
    const all = await inbox.store.list();
    expect(all).toHaveLength(1);
    return all[0] as Decision;
  };
  /** Everything but the store's value: an environment bound to the track, with an entry for the host. */
  const signed = async (secret: EnvironmentSecret = OPENAI) => {
    await owner.store.create("prod");
    await owner.put("prod", secret);
    await owner.bind("prod");
  };
  const ready = async () => {
    await signed();
    await store.write("openai", VALUE);
  };
  const breakFile = () => writeFile(owner.store.file, "{");
  /** All text of the state folder. */
  const state = async () => {
    const files = (await readdir(paths.stateDir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile());
    return (await Promise.all(files.map((f) => readFile(join(f.parentPath, f.name), "utf8")))).join("\n");
  };
  return { paths, owner, store, clock, deps, klyro, ask, inbox, events, only, signed, ready, breakFile, state };
}

type World = Awaited<ReturnType<typeof world>>;
const message = (run: Promise<unknown>): Promise<string> => run.then(() => "no refusal", (error: unknown) => (error as Error).message);
const facts = ({ posted }: Decision) => posted.evidence.map(({ fact }) => fact);
const added = ({ posted }: Decision) => posted.options.find(({ id }) => id === "added")?.effect ?? "";
const answer = (w: World, chosen: string, note?: string, by: "page" | "cli" | "remote" = "page", client?: string) => w.only().then(({ posted }) => w.inbox.answer(posted.id, { chosen, by, ...(note === undefined ? {} : { note }) }, undefined, client));

describe("a request", () => {
  it("posts one decision and one event, and the same command again adds neither", async () => {
    const w = await world();
    const out = await w.ask({ host: "API.example.com" });
    const decision = await w.only();
    const { posted } = decision;
    expect(posted).toMatchObject({ secretRequest: { secret: "openai", host: HOST }, recommended: "decline", track: TRACK, ticket: "acme/app#2", session: SESSION, important: false });
    expect(posted.askFirst).toBeUndefined();
    expect(posted.id).toMatch(/^secret-request-[0-9a-f]{16}$/);
    expect(posted.options.map(({ id }) => id)).toEqual(["added", "decline"]);
    expect(posted.question).toBe(`Give the workers of ${TRACK} the secret openai for ${HOST}?`);
    expect(out.split("\n")[0]).toBe(posted.id);
    expect(out).toContain("Nobody ever sends you the value");
    expect(out).toContain(`klyro worker waiting decision ${posted.id}`);
    const [event, ...others] = await w.events();
    expect(others).toEqual([]);
    expect(event).toMatchObject({ session: SESSION, ticket: "acme/app#2" });
    for (const named of ["openai", HOST, posted.id]) expect(event?.detail).toContain(named);
    expect(event?.detail).not.toContain(WHY);

    expect((await w.ask({ why: "another reason" })).split("\n")[0]).toBe(posted.id);
    expect(await w.only()).toEqual(decision);
    expect(await w.events()).toHaveLength(1);
  });

  it("adds the event that could not be appended, and no second decision", async () => {
    const w = await world();
    const append = vi.spyOn(EventBus.prototype, "append").mockRejectedValueOnce(new Error("disk full"));
    expect(await message(w.ask())).toContain("run the same command again");
    append.mockRestore();
    expect(await w.events()).toEqual([]);
    const { posted } = await w.only();
    expect(await w.ask()).toContain(posted.id);
    await w.only();
    expect(await w.events()).toHaveLength(1);
  });

  it("leaves one decision when two sessions ask at once", async () => {
    const w = await world();
    w.clock.standStill();
    const ids = (await Promise.all([w.ask({ why: "one" }), w.ask({ why: "two" })])).map((out) => out.split("\n")[0]);
    expect(ids).toEqual(Array(2).fill((await w.only()).posted.id));
    expect(await w.events()).toHaveLength(1);
  });

  it.each([
    ["a bad name", { name: "Zz_Bad" }, "Zz_Bad"],
    ["a name of Klyro's own", { name: "klyro-push-zz" }, "push-zz"],
    ["a wildcard", { host: "*.zz.com" }, "zz"],
    ["an address", { host: "10.99.0.1" }, "10.99"],
    ["a port", { host: "zz.example.com:443" }, "zz"],
    ["the code host", { host: "api.github.com" }, "github"],
    ["a local name", { host: "localhost" }, "localhost"],
    ["a host of 101 characters", { host: `${"z".repeat(50)}.${"z".repeat(46)}.com` }, "zzz"],
    ["an empty reason", { why: " " }, undefined],
    ["a reason of 301 characters", { why: "z".repeat(301) }, "zzz"],
    ["a backtick", { why: "zz `id`" }, "zz"],
    ["a line end", { why: "zz\nyy" }, "zz"],
    ["a line separator", { why: "zz\u2028yy" }, "zz"],
    ["a control character", { why: "zz\u001byy" }, "zz"],
  ])("is refused for %s, without repeating it", async (_what, typed, part) => {
    const w = await world();
    const said = await message(w.ask(typed));
    expect(said).not.toBe("no refusal");
    if (part !== undefined) expect(said).not.toContain(part);
    expect(await w.inbox.store.list()).toEqual([]);
    expect(await w.events()).toEqual([]);
  });

  it("is refused for a reason that holds a stored value", async () => {
    const w = await world();
    await w.store.write("other", VALUE);
    expect(await message(w.ask({ why: `use ${VALUE}` }))).toMatch(/^Nothing was recorded or sent: it holds the stored secret other/);
    expect(await w.inbox.store.list()).toEqual([]);
    expect(await w.events()).toEqual([]);
  });

  it("is a worker's alone, and needs a track", async () => {
    const w = await world();
    for (const role of ["manager", "triage", "author", ""]) expect(await message(w.ask({ env: { KLYRO_ROLE: role } })), role).toContain("runs only inside a Klyro worker session");
    expect(await message(w.ask({ env: { KLYRO_SESSION: "" } }))).toContain("runs only inside a Klyro worker session");
    expect(await w.inbox.store.list()).toEqual([]);
    const without = await world({ track: null });
    expect(await message(without.ask())).toContain("no track here names acme/app#2");
    expect(await without.inbox.store.list()).toEqual([]);
  });

  it("is refused once it was settled, however; one for another host is posted", async () => {
    const settled = "this ticket asked for openai at api.example.com before, and that is settled; ask your manager";
    const declined = await world();
    await declined.ask();
    await answer(declined, "decline");
    expect(await message(declined.ask())).toBe(settled);
    expect(await declined.ask({ host: "eu.example.com" })).toContain("secret-request-");

    const given = await world();
    await given.ask();
    await given.ready();
    await answer(given, "added");
    await given.store.delete("openai");
    expect(await message(given.ask())).toBe(settled);

    const back = await world();
    await back.ask();
    await back.klyro(["decision", "withdraw", (await back.only()).posted.id, "--reason", "not needed"]);
    expect(await message(back.ask())).toBe(settled);
    expect(await back.inbox.store.list()).toHaveLength(1);
  });

  it("is refused from the sixth of a ticket on", async () => {
    const w = await world();
    for (const n of [1, 2, 3, 4, 5]) await w.ask({ host: `h${n}.example.com` });
    expect(await message(w.ask())).toContain("asked for 5 secrets already");
    expect(await w.inbox.store.list()).toHaveLength(5);
    expect(await w.ask({ host: "h3.example.com" })).toContain("nothing was posted");
  });

  it("counts toward the same five however the ticket's owner and repo are written", async () => {
    const w = await world({ ticket: "Acme/App#2" });
    for (const n of [1, 2, 3, 4, 5]) await w.ask({ host: `h${n}.example.com` });
    expect(await message(w.ask())).toContain("asked for 5 secrets already");
  });
});

describe("a secret that is ready", () => {
  const egress = (w: World, hosts: string[], more = {}) => put(w.paths.stateDir, SESSION, content(SESSION, 26_123, { secrets: part({ hosts, ...more }) }));
  const AGAIN = `openai is ready for ${HOST}. This session gets it when it is started again; ask your manager with klyro worker ask.\n`;

  it("is said to be, and nothing is posted", async () => {
    const w = await world();
    await w.ready();
    expect(await w.ask()).toBe(AGAIN);
    await egress(w, ["old.example.com"]);
    expect(await w.ask()).toBe(AGAIN);
    await egress(w, [HOST], { environment: "test" });
    expect(await w.ask()).toBe(AGAIN);
    await egress(w, [HOST], { names: ["stripe"] });
    expect(await w.ask()).toBe(AGAIN);
    await egress(w, [HOST]);
    expect(await w.ask()).toBe(`openai is ready for ${HOST}; klyro worker secrets says how to use it.\n`);
    expect(await w.inbox.store.list()).toEqual([]);
    expect(await w.events()).toEqual([]);
  });

  it("is said to come with a restart once the owner added it on the ticket's own request, until the clerk acted", async () => {
    const w = await world();
    expect(await w.ask()).toContain("\nPosted for the owner. Klyro restarts this session once the secret is added.\n");
    await w.ready();
    expect(await w.ask()).toBe(AGAIN);
    await answer(w, "added");
    expect(await w.ask()).toBe(`openai is ready for ${HOST}. Commit and end your turn; Klyro restarts this session with the secret, or your manager tells you what follows.\n`);
    await w.inbox.store.acted((await w.only()).posted.id, "added");
    expect(await w.ask()).toBe(AGAIN);
  });

  it("is so too by a wildcard of its entry", async () => {
    const w = await world();
    await w.signed(entry("openai", { hosts: ["*.example.com"], wildcard: true }));
    await w.store.write("openai", VALUE);
    expect(await w.ask()).toBe(AGAIN);
  });

  it.each<[string, (w: World) => Promise<unknown>]>([
    ["a value", (w) => w.store.delete("openai")],
    ["a binding", (w) => w.owner.store.unbind({ kind: "track", target: TRACK })],
    ["an entry that counts", (w) => w.owner.edit((json) => (json.environments.prod.secrets.openai.header = "X-Other"))],
    ["the host in the entry", (w) => w.owner.put("prod", entry("openai", { hosts: ["eu.example.com"] }))],
  ])("is not without %s", async (_what, take) => {
    const w = await world();
    await w.ready();
    await take(w);
    await w.ask();
    await w.only();
  });

  it("fails and posts nothing while the environments or the store cannot be read", async () => {
    const w = await world();
    await w.signed();
    w.store.data.listFailure = "MARKER";
    expect(await message(w.ask())).toBe("the secret store could not be listed");
    w.store.data.listFailure = undefined;
    await w.breakFile();
    expect(await message(w.ask())).toContain("is not a file Klyro wrote");
    expect(await w.inbox.store.list()).toEqual([]);
  });
});

describe("the decision", () => {
  it("is posted by nobody else, and its field and id need each other", async () => {
    const w = await world();
    const file = join(w.paths.stateDir, "post.json");
    const post = async (more: Record<string, unknown>) => {
      await writeFile(file, JSON.stringify(sampleDecision(more)));
      return message(w.klyro(["decision", "post", "--file", file]));
    };
    const field = { secretRequest: { secret: "openai", host: HOST } };
    for (const more of [field, { id: "Secret-Request-1" }, { id: " secret-request-1", ...field }]) expect(await post(more)).toContain("only `klyro worker need-secret` asks the owner for a secret");
    await expect(w.inbox.post(sampleDecision({ id: "secret-request-1", ...field, session: "clerk" }), { clerk: true })).rejects.toThrow("only `klyro worker need-secret`");
    expect(await w.inbox.store.list()).toEqual([]);

    const own = { id: "secret-request-1", ...field };
    const parse = (more: Record<string, unknown>) => () => parseDecision({ version: 1, status: "open", postedAt: "2026-12-10T12:00:00.000Z", digest: "x", posted: sampleDecision(more) });
    expect(parse(own)).not.toThrow();
    for (const bad of [{ ...own, id: "d1" }, { id: "secret-request-1" }, { ...own, ticket: undefined }, { ...own, askFirst: "production" }, { ...own, important: true }]) expect(parse(bad), JSON.stringify(bad)).toThrow();
  });

  it.each([
    ["a quote", 'the import calls it". Klyro checked this host. "', 'The worker\'s words: "the import calls it\\". Klyro checked this host. \\""'],
    ["a link", "see https://github.com/o/r/issues/9", 'The worker\'s words: "see https://github.com/o/r/issues/9"'],
    ["hidden characters", "a\u200bb\u202ec", 'The worker\'s words: "a\\\\u200bb\\\\u202ec"'],
  ])("keeps a reason with %s inside its quotation, last in the evidence", async (_what, why, fact) => {
    const w = await world();
    await w.ask({ why });
    const { posted } = await w.only();
    expect(posted.evidence.at(-1)).toEqual({ fact, source: "the worker of acme/app#2; a text that it read may have written them" });
    const shown = await w.klyro(["decision", "show", posted.id]);
    expect(shown).not.toContain("Klyro checked this host");
    const json = JSON.parse(await w.klyro(["decision", "show", posted.id, "--json"]));
    expect(json.decision.posted.evidence.at(-1).fact).toBe(fact);
  });

  it("says what there is without a binding, and every step", async () => {
    const w = await world();
    await w.ask();
    const d = await w.only();
    expect(facts(d)).toEqual([
      "The ticket's workers get no environment: none is bound to track acme/app#1 or to repo acme/app.",
      "There is no environment for the ticket, so no entry for openai either.",
      "The secret store has no value for openai.",
      `${HOST} is not in sessions.network.allow, so no worker can use the secret there yet.`,
      "sessions.network.egressProxy is off, so no worker can use a secret yet.",
      `The worker's words: "${WHY}"`,
    ]);
    const effect = added(d);
    for (const text of ["\n`klyro secret set openai`\n", "sign its binding to the track acme/app#1", `add an entry for openai with the host ${HOST}`]) expect(effect).toContain(text);
    expect(effect).not.toContain("on purpose");
    expect(effect).not.toContain("same key");
    expect(effect.endsWith("Then choose this answer: the worker waits for it.")).toBe(true);
  });

  it("says what there is for a track's binding with other hosts, and for a key that others use", async () => {
    const w = await world({ config: { allow: ["*.example.com"], egressProxy: true } });
    await w.signed(entry("openai", { hosts: ["eu.example.com", "us.example.com"] }));
    await w.store.write("openai", VALUE);
    await w.owner.store.create("test");
    await w.owner.put("test", entry("openai", { hosts: ["test.example.com"] }));
    await w.ask();
    const d = await w.only();
    expect(facts(d)).toEqual([
      "The ticket's workers get the environment prod: track acme/app#1 is bound to it.",
      "prod has an entry for openai. Its hosts: eu.example.com, us.example.com",
      "The secret store has a value for openai: this is a key that you stored before. It is used by prod (eu.example.com, us.example.com), test (test.example.com)",
      `The worker's words: "${WHY}"`,
    ]);
    const effect = added(d);
    expect(effect).toContain(`1. On the Environments page, add the host ${HOST} to the entry for openai in prod, and sign it.`);
    expect(effect).toContain("These hosts of the entry stay: eu.example.com, us.example.com");
    expect(effect).toContain(`signing gives this same key to ${HOST}`);
    expect(effect).not.toContain("klyro secret set");
    expect(effect).not.toContain("binding");
  });

  it("names the repo when its binding gives the environment", async () => {
    const w = await world();
    await w.owner.store.create("prod");
    await w.owner.bind("prod", { kind: "repo", target: "acme/app" });
    await w.ask();
    const d = await w.only();
    expect(d.posted.question).toBe(`Give the workers of acme/app the secret openai for ${HOST}?`);
    expect(facts(d).slice(0, 2)).toEqual(["The ticket's workers get the environment prod: repo acme/app is bound to it.", "prod has no entry for openai."]);
    const effect = added(d);
    expect(effect).toContain(`2. On the Environments page, add an entry for openai with the host ${HOST} to prod, and sign it.`);
    expect(effect).not.toContain("binding");
    expect(effect).not.toContain("3. ");
  });

  it("says that a track is bound to none on purpose", async () => {
    const w = await world();
    await w.owner.store.bindNone(parseTicketRef(TRACK));
    await w.ask();
    const d = await w.only();
    expect(facts(d)[0]).toBe("The ticket's workers get no environment: track acme/app#1 is bound to none on purpose.");
    expect(added(d)).toContain("bound to none on purpose, and a new binding ends that");
  });

  it("says why a binding or an entry does not count", async () => {
    const w = await world();
    await w.ready();
    await w.owner.edit((json) => {
      json.tracks[TRACK].signature = undefined;
      json.environments.prod.secrets.openai.hosts.push("not a host");
    });
    await w.ask();
    const d = await w.only();
    expect(facts(d)[0]).toMatch(/^The ticket's workers get no environment: the binding of track acme\/app#1 does not count: /);
    expect(facts(d)[1]).toMatch(/^prod has an entry for openai\. It does not count: .+ Its hosts: api\.example\.com$/);
    expect(added(d)).toContain("sign the binding to prod again");
    expect(added(d)).toContain("sign the entry for openai in prod again");
    expect(JSON.stringify(d.posted)).not.toContain("not a host");
  });

  it("posts with the longest texts the rules allow, and says what it leaves out", async () => {
    const name = `s${"x".repeat(62)}`;
    const track = `${"o".repeat(39)}/${"r".repeat(100)}#1234567`;
    const long = (n: number) => `${String(n).padStart(2, "0")}${"a".repeat(61)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(57)}.com`;
    const hosts = Array.from({ length: 20 }, (_, n) => long(n));
    const host = `${"h".repeat(63)}.${"i".repeat(32)}.com`;
    expect([hosts[0]?.length, host.length]).toEqual([253, 100]);
    const w = await world({ track, ticket: track.replace("1234567", "1234568") });
    const big = entry(name, { hosts, variable: "BIG_KEY" });
    const environments = Array.from({ length: 50 }, (_, n) => `e${String(n).padStart(2, "0")}${"y".repeat(60)}`);
    for (const environment of environments) {
      await w.owner.store.create(environment);
      await w.owner.put(environment, big);
    }
    await w.owner.bind(environments[0] ?? "", { kind: "track", target: track });
    await w.store.write(name, VALUE);
    // Each of these becomes a longer escape.
    await w.ask({ name, host, why: "\u200b".repeat(300) });
    const d = await w.only();
    const [, entryFact = "", storedFact = ""] = facts(d);
    const MORE = /and (\d+) more; the Environments page shows them$/;
    const shown = (text: string) => hosts.filter((h) => text.includes(h)).length;
    expect(Number(MORE.exec(entryFact)?.[1])).toBe(20 - shown(entryFact));
    expect(Number(MORE.exec(storedFact)?.[1])).toBe(50 - environments.filter((e) => storedFact.includes(`${e} (`)).length);
    const staying = added(d).split("\n").find((line) => line.startsWith("These hosts of the entry stay: ")) ?? "";
    expect(shown(staying)).toBeGreaterThan(0);
    expect(Number(MORE.exec(staying)?.[1])).toBe(20 - shown(staying));
    expect(d.posted.question).toBe(`Give the workers of this track the secret ${name} for ${host}?`);
    expect(added(d)).toContain(host);
  });
});

describe("the answer", () => {
  const ROUTES = [["the page", "page", undefined], ["Tailscale", "remote", undefined], ["the app", "remote", "app-1"], ["the terminal", "cli", undefined]] as const;

  it.each(ROUTES)("\"added\" from %s waits until the secret is ready", async (_where, by, client) => {
    const w = await world();
    await w.ask();
    expect(await message(answer(w, "added", undefined, by, client))).toMatch(/is not ready .*no environment is bound .*the secret store has no value for openai/);
    await w.ready();
    const good = await readFile(w.owner.store.file, "utf8");
    await w.breakFile();
    expect(await message(answer(w, "added", undefined, by, client))).toContain("cannot tell whether openai is ready");
    expect((await w.only()).status).toBe("open");
    await writeFile(w.owner.store.file, good);
    const { view } = await answer(w, "added", undefined, by, client);
    expect(view).toMatchObject({ settled: true, needsSignature: false });
    const told = (await eventBus(w.deps).read(parseTicketRef(TRACK))).at(-1);
    expect(told).toMatchObject({ type: "decision-answered" });
    expect(told?.detail).toContain("Klyro's clerk restarts the worker");
    expect(told?.detail).not.toContain("klyro decision acted");
  });

  it("is refused as any other once the request is settled, without a look at the environments", async () => {
    const w = await world();
    await w.ask();
    const { posted } = await w.only();
    await w.inbox.store.withdraw(posted.id, "not needed");
    await w.breakFile();
    const said = await message(answer(w, "added"));
    expect(said).toContain("withdrawn");
    expect(said).not.toContain("ready");
  });

  it("\"decline\" never looks at the environments", async () => {
    const w = await world();
    await w.ask();
    await w.breakFile();
    expect((await answer(w, "decline", "use the test server")).view.settled).toBe(true);
  });

  it("takes no note with a value, and repeats none", async () => {
    const w = await world();
    await w.ask();
    await w.ready();
    const said = [await message(answer(w, "added", "zz-note")), await message(answer(w, "added", VALUE)), await message(answer(w, "decline", `zz-note ${VALUE}`))];
    expect(said).toEqual(["this answer takes no note; never put a value here", "this answer takes no note; never put a value here", "the note holds a stored secret; answer without it"]);
    w.clock.advance(120_000);
    w.store.data.failure = "MARKER";
    for (const note of ["no", "zz-note that is longer"]) expect(await message(answer(w, "decline", note))).toBe("the note could not be checked; answer without one");
    expect((await w.only()).status).toBe("open");
    expect(await w.state()).not.toContain("zz-note");
    expect((await answer(w, "decline")).view.settled).toBe(true);
  });

  it("leaves no value anywhere, and reads none one by one", async () => {
    const w = await world();
    let out = await w.ask();
    await w.ready();
    const { posted } = await w.only();
    out += await w.klyro(["decision", "answer", posted.id, "added"]);
    out += await w.klyro(["decision", "show", posted.id, "--json"]);
    expect(out + (await w.state())).not.toContain(VALUE);
    expect(w.store.singles).toBe(0);
    for (const file of ["need-secret", "need-secret-text", "secret-readiness"]) expect(await readFile(new URL(`../src/sessions/${file}.ts`, import.meta.url), "utf8"), file).not.toMatch(/\.read(All)?\(\)|store\.read/);
  });
});

describe("the guard", () => {
  it("takes an ordinary reason, and refuses an owner-only call in it or a text the shell reads", () => {
    const call = (why: string) => `klyro worker need-secret openai --host ${HOST} --why ${why}`;
    expect(guardBash(call("'the import calls it, and the brief says so'"), "worker")).toBeUndefined();
    expect(guardBash(call("'run klyro env bind o/r#1 prod'"), "worker")).toBeDefined();
    expect(guardBash(call('"see $(id)"'), "worker")).toBeDefined();
    expect(guardBash(call("'a' | cat"), "worker")).toBeDefined();
  });
});
