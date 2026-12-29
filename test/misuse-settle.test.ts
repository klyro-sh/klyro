// What the owner sees of the record of misused secrets, and how they settle it: the Inbox item, the page's action and `klyro secret misuse`.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configSchema } from "../src/config.js";
import { type ContextDeps, createWebViews, feedWatch } from "../src/context.js";
import { type MisuseEntry, misuseFile, type MisusePlace, MisuseRecorder, misuseSeen, readMisuses, RECORD_UNREADABLE, WORKER_SESSION } from "../src/egress/misuse.js";
import type { Inbox } from "../src/decisions/inbox.js";
import { SECRET_OWNER_ONLY } from "../src/owner-only.js";
import { parseTicketRef } from "../src/refs.js";
import { SessionService } from "../src/sessions/service.js";
import { DEFAULT_SWITCHES, type TrackEntry } from "../src/tracks/registry.js";
import { portalActions } from "../src/web/actions.js";
import { nowSchema } from "../src/web/schemas.js";
import { WebViews } from "../src/web/views.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { world } from "./secret-store-world.js";

afterEach(() => vi.unstubAllEnvs());

const TICKET = parseTicketRef("Acme/App#7");
const SESSION = SessionService.nameFor("worker", TICKET);
const OTHER = SessionService.nameFor("worker", parseTicketRef("Acme/App#8"));
const T0 = new FakeClock().now();
const at = (ms: number): string => new Date(T0 + ms).toISOString();
const BUSY = "Klyro is busy with the record of misuses; try again.";
const NEWER = `There are new misuses of ${SESSION}; look again.`;
const HOST_WORDS = "for a host that is not the secret's, or after the owner removed the secret";
const HEADER_WORDS = "in a wrong header, or not as its header's whole value";
const KEY = "sk-FAKEKEY0123456789abcdef";

type Secrets = MisuseEntry["secrets"];
const secret = (name: string, place: MisusePlace, count = 1, host = "x.example.com"): Secrets[number] => ({ secret: name, places: [{ place, host, count }] });
const entry = (secrets: Secrets = [secret("openai", "header")], more: Partial<MisuseEntry> = {}): MisuseEntry => ({ session: SESSION, track: "acme/app#1", first: at(-600_000), last: at(-300_000), secrets, ...more });
const recordOf = (...sessions: MisuseEntry[]): string => `${JSON.stringify({ version: 1, sessions })}\n`;

async function put(stateDir: string, text: string): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  await writeFile(misuseFile(stateDir), text);
}

/** The Now view over a real record, with one worker listed or none. */
async function inbox({ listed = true, registered = true } = {}) {
  const dir = await tempDir();
  const clock = new FakeClock();
  const track: TrackEntry = { ref: parseTicketRef("Acme/App#1"), addedAt: at(0), switches: { ...DEFAULT_SWITCHES, paused: true }, gateSources: {} as TrackEntry["gateSources"] };
  const session = { record: { name: SESSION, role: "worker", ref: "Acme/App#7", startedAt: at(0), cwd: "/w" }, state: "running" };
  const views = new WebViews({
    registry: { list: async () => (registered ? [track] : []) },
    tracks: async () => {
      throw new Error("not signed in");
    },
    sessions: async () => ({ list: async () => (listed ? [session] : []) }) as never,
    store: { list: async () => [] },
    settled: async () => false,
    events: { read: async () => [], cursor: async () => 0 },
    doctor: async () => [{ name: "tmux", status: "fail", detail: "not found" }] as never,
    config: async () => configSchema.parse({}),
    settings: { recent: async () => [] },
    clock,
    misuses: () => readMisuses(dir),
  });
  const items = async () => {
    const now = await views.now();
    expect(nowSchema.safeParse(now).error).toBeUndefined();
    return now.needsYou.filter((n) => n.id?.startsWith("misuse:"));
  };
  return { dir, clock, views, items };
}

describe("the item of a misuse", () => {
  it("names a listed worker's ticket, with Peek, Open terminal and Settle, and counts", async () => {
    const w = await inbox();
    const before = (await w.views.waiting()).waiting;
    const e = entry();
    await put(w.dir, recordOf(e));
    expect(await w.items()).toEqual([
      expect.objectContaining({
        kind: "session",
        id: `misuse:${SESSION}`,
        label: "Secret misuse",
        title: "Did the worker on Acme/App#7 misuse a secret?",
        text: `Klyro's egress proxy stopped 1 request 5 min ago, for a secret's placeholder where it may not stand: openai ${HEADER_WORDS}, once, to the host x.example.com.`,
        command: "klyro secret misuse",
        since: e.first,
        track: "Acme/App#1",
        ticket: "Acme/App#7",
        actions: [
          { id: "peek", label: "Peek", session: SESSION, role: "worker" },
          { id: "open-terminal", label: "Open terminal", session: SESSION, role: "worker" },
          { id: "settle-misuse", label: "Settle", session: SESSION, seen: `${e.first} 1` },
        ],
      }),
    ]);
    expect((await w.views.waiting()).waiting).toBe(before + 1);
  });

  it("stays after the session is gone, with its name and Settle alone, and names no track that is not registered", async () => {
    const w = await inbox({ listed: false, registered: false });
    await put(w.dir, recordOf(entry()));
    const [item] = await w.items();
    expect(item?.title).toBe(`Did ${SESSION} misuse a secret?`);
    expect(item?.actions?.map((a) => a.id)).toEqual(["settle-misuse"]);
    expect(item).not.toHaveProperty("track");
    expect(item).not.toHaveProperty("ticket");
  });

  it("names every host pair, then every plain one, then five of the others", async () => {
    const w = await inbox();
    const names = (prefix: string) => Array.from({ length: 7 }, (_, i) => `${prefix}${i}`);
    await put(w.dir, recordOf(entry([...names("head").map((n) => secret(n, "header")), secret("plain0", "plain"), ...names("host").map((n) => secret(n, "host"))])));
    const text = (await w.items())[0]?.text ?? "";
    expect(text.match(/\b(?:head|plain|host)\d/g)).toEqual([...names("host"), "plain0", ...names("head").slice(0, 5)]);
    expect(text).toContain("; and 2 more.");
    expect(text).toContain("stopped 15 requests, the last one 5 min ago");
    expect(text).not.toContain("Later requests");
  });

  it("says once that later requests may have gone elsewhere, when a pair came more than once", async () => {
    const w = await inbox();
    await put(w.dir, recordOf(entry([secret("openai", "host", 2), secret("stripe", "body", 3)])));
    const text = (await w.items())[0]?.text ?? "";
    expect(text).toContain(`openai ${HOST_WORDS}, 2 times, first to the host x.example.com; stripe in a body, 3 times, first to the host x.example.com. Later requests may have gone to other hosts.`);
    expect(text.split("Later requests")).toHaveLength(2);
  });

  it("escapes control and direction characters of a host", async () => {
    const w = await inbox();
    await put(w.dir, recordOf(entry([secret("openai", "host", 1, "a\u001b[2J\u202eb.example.com")])));
    const text = (await w.items())[0]?.text ?? "";
    expect(text).toContain("to the host a\\u001b[2J\\u202eb.example.com");
    expect(text).not.toMatch(/[\u001b\u202e]/);
  });

  it("gives none without a record, and one of its own for a record that cannot be read, beside the others", async () => {
    const w = await inbox();
    expect(await w.items()).toEqual([]);
    for (const text of ["MARKER not json", JSON.stringify({ version: 1, sessions: [], MARKER: 1 })]) {
      await put(w.dir, text);
      const now = await w.views.now();
      expect(now.needsYou.filter((n) => n.id?.startsWith("misuse:"))).toEqual([{ kind: "health", id: "misuse:record", label: "Klyro", title: "Klyro cannot read the record of misused secrets", text: RECORD_UNREADABLE, related: [] }]);
      expect(now.needsYou.map((n) => n.id)).toContain("check:tmux");
      expect(JSON.stringify(now)).not.toContain("MARKER");
    }
    expect(RECORD_UNREADABLE).toContain("misuse.json");
  });

  it("is made from the record in the state folder by the views Klyro serves", async () => {
    const paths = await tempPaths();
    await put(paths.stateDir, recordOf(entry()));
    const views = createWebViews({ env: {}, paths, run: fakeRunner(() => undefined).run, clock: new FakeClock() }, { store: { list: async () => [] } } as unknown as Inbox);
    expect((await views.now()).needsYou.map((n) => n.id)).toContain(`misuse:${SESSION}`);
  });

  it("is read again when the record changes", () => {
    const paths = { configDir: "/c", configFile: "/c/config.json", stateDir: "/s" };
    expect(feedWatch({ paths } as unknown as ContextDeps).find(({ what }) => what === "sessions")?.paths).toContain(misuseFile("/s"));
  });
});

describe("settling on the page", () => {
  async function page(text: string) {
    const stateDir = await tempDir();
    const clock = new FakeClock();
    await put(stateDir, text);
    const actions = portalActions({ env: {}, paths: { stateDir }, run: fakeRunner(() => undefined).run, clock } as unknown as ContextDeps);
    return { stateDir, clock, settle: (seen: string) => actions.settleMisuse(SESSION, seen), file: () => readFile(misuseFile(stateDir), "utf8") };
  }

  it("removes the entry shown, also when only a count grew, and keeps the others", async () => {
    const shown = misuseSeen(entry());
    const other = entry(undefined, { session: OTHER });
    const p = await page(recordOf(entry([secret("openai", "header", 9)], { last: at(0) }), other));
    expect(await p.settle(shown)).toEqual({ command: `klyro secret misuse settle ${SESSION}`, text: `The misuses of ${SESSION} are settled.` });
    expect(await p.file()).toBe(recordOf(other));
    // Gone already.
    await p.settle(shown);
    expect(await p.file()).toBe(recordOf(other));
  });

  it.each<[string, MisuseEntry]>([
    ["another first", entry(undefined, { first: at(-599_999) })],
    ["one pair more", entry([secret("openai", "header"), secret("openai2", "host")])],
    ["one place more", entry([{ secret: "openai", places: [...secret("openai", "header").places, ...secret("openai", "host").places] }])],
  ])("refuses with %s and changes nothing", async (_what, now) => {
    const p = await page(recordOf(now));
    await expect(p.settle(misuseSeen(entry()))).rejects.toThrow(NEWER);
    expect(await p.file()).toBe(recordOf(now));
  });

  it("refuses while the record cannot be read, and leaves it", async () => {
    const p = await page("{");
    await expect(p.settle(misuseSeen(entry()))).rejects.toThrow(RECORD_UNREADABLE);
    expect(await p.file()).toBe("{");
  });

  it("gives up on the lock within 5 seconds, while the item is still read at once", async () => {
    const w = await inbox();
    await put(w.dir, recordOf(entry()));
    await writeFile(`${misuseFile(w.dir)}.lock`, String(process.pid));
    const actions = portalActions({ env: {}, paths: { stateDir: w.dir }, run: fakeRunner(() => undefined).run, clock: w.clock } as unknown as ContextDeps);
    const start = w.clock.now();
    expect(await w.items()).toHaveLength(1);
    expect(w.clock.now()).toBe(start);
    await expect(actions.settleMisuse(SESSION, misuseSeen(entry()))).rejects.toThrow(BUSY);
    expect(w.clock.now() - start).toBeGreaterThan(0);
    expect(w.clock.now() - start).toBeLessThanOrEqual(5_000);
    expect(await readMisuses(w.dir)).toHaveLength(1);
  });

  it("gives a new entry and item for the next misuse", async () => {
    const w = await inbox();
    const recorder = new MisuseRecorder({ stateDir: w.dir, clock: w.clock, after: () => () => {}, log: () => {} });
    const misuse = async () => {
      recorder.record(SESSION, "acme/app#1", { secret: "openai", host: "x.example.com", place: "host" });
      recorder.stop();
      await recorder.settled();
    };
    recorder.record(SESSION, "acme/app#1", { secret: "openai", host: "x.example.com", place: "host" });
    await recorder.settled();
    const [first] = await readMisuses(w.dir);
    const actions = portalActions({ env: {}, paths: { stateDir: w.dir }, run: fakeRunner(() => undefined).run, clock: w.clock } as unknown as ContextDeps);
    await actions.settleMisuse(SESSION, misuseSeen(first as MisuseEntry));
    expect(await w.items()).toEqual([]);
    // The write waits up to 10 seconds; the recorder's end does it at once.
    await misuse();
    await recorder.end();
    const [item] = await w.items();
    expect(item?.id).toBe(`misuse:${SESSION}`);
    expect(item?.since).not.toBe(first?.first);
  });
});

describe("klyro secret misuse", () => {
  const settled = (e: MisuseEntry) => `Settled the misuses of ${e.session}:\n`;

  it("lists every pair of every entry, and settle prints what it removed", async () => {
    const w = await world();
    const others = Array.from({ length: 7 }, (_, i) => secret(`head${i}`, "header"));
    const one = entry([...others, secret("openai", "host", 2, "a\u001bb.example.com")]);
    const two = entry(undefined, { session: OTHER });
    await put(w.paths.stateDir, recordOf(one, two));
    const lines = [...others.map((s) => `  ${s.secret} ${HEADER_WORDS}, once, to the host x.example.com\n`), `  openai ${HOST_WORDS}, 2 times, first to the host a\\u001bb.example.com\n`, "  Later requests may have gone to other hosts.\n"].join("");
    const head = (e: MisuseEntry) => `${e.session}, on acme/app#1, first ${e.first}, last ${e.last}:\n`;
    expect(await w.klyro(["misuse"])).toEqual({ error: undefined, out: `${head(one)}${lines}${head(two)}  openai ${HEADER_WORDS}, once, to the host x.example.com\n` });
    expect(await w.klyro(["misuse", "settle", SESSION])).toEqual({ error: undefined, out: `${settled(one)}${lines}` });
    expect(await readMisuses(w.paths.stateDir)).toEqual([two]);
    const again = await w.klyro(["misuse", "settle", SESSION]);
    expect(again).toEqual({ error: undefined, out: "No misuse of that session is recorded; nothing was removed.\n" });
    await w.klyro(["misuse", "settle", OTHER]);
    expect((await w.klyro(["misuse"])).out).toBe("No misuse of a secret is recorded.\n");
    expect((await w.activity())[0]).toEqual(["secret misuse settle", SESSION, true]);
  });

  it("refuses any other word, and repeats and logs none", async () => {
    const w = await world();
    await put(w.paths.stateDir, recordOf(entry()));
    for (const argv of [[KEY], ["--x", KEY], [KEY, "settle"], ["settle"], ["settle", KEY], ["settle", `klyro-worker-${KEY}`], ["settle", SESSION, KEY], ["settle", SESSION, SESSION], ["settle", `--${KEY}`]]) {
      const { error, out } = await w.klyro(["misuse", ...argv]);
      expect(error, argv.join(" ")).toMatch(/^use `klyro secret misuse/);
      expect(out).not.toContain(KEY);
    }
    expect(await w.activity()).toEqual([]);
    expect(await readMisuses(w.paths.stateDir)).toEqual([entry()]);
    expect((await w.klyro([])).error).toContain("`klyro secret misuse settle <session>`");
  });

  it("refuses in a session of any role, before it reads", async () => {
    const w = await world();
    await put(w.paths.stateDir, "{");
    for (const role of ["worker", "manager", "triage"]) {
      for (const argv of [["misuse"], ["misuse", "settle", SESSION]]) expect((await w.klyro(argv, "", { env: { PATH: w.bin, KLYRO_ROLE: role } })).error).toBe(SECRET_OWNER_ONLY);
    }
  });

  it("refuses with a record that cannot be read, and leaves it", async () => {
    const w = await world();
    await put(w.paths.stateDir, "MARKER");
    for (const argv of [["misuse"], ["misuse", "settle", SESSION]]) expect(await w.klyro(argv)).toEqual({ error: RECORD_UNREADABLE, out: `klyro: ${RECORD_UNREADABLE}\n` });
    expect(await readFile(misuseFile(w.paths.stateDir), "utf8")).toBe("MARKER");
    expect(await w.activity()).toEqual([]);
  });

  it("lists at once while the lock is held, and settle gives up within 5 seconds", async () => {
    const w = await world();
    const clock = new FakeClock();
    await put(w.paths.stateDir, recordOf(entry()));
    await writeFile(join(w.paths.stateDir, "misuse.json.lock"), String(process.pid));
    expect((await w.klyro(["misuse"], "", { clock })).out).toContain(SESSION);
    expect(clock.now()).toBe(T0);
    expect((await w.klyro(["misuse", "settle", SESSION], "", { clock })).error).toBe(BUSY);
    expect(clock.now() - T0).toBeLessThanOrEqual(5_000);
    expect(await readMisuses(w.paths.stateDir)).toHaveLength(1);
  });
});

it("takes every worker's name as a session's, and no other", () => {
  for (const ref of ["Acme/App#7", "o/r#123456", "a-b/C.d_e#1", "linear:workspace:owner/repo:APP-123"]) expect(SessionService.nameFor("worker", parseTicketRef(ref))).toMatch(WORKER_SESSION);
  for (const name of [SessionService.nameFor("manager", TICKET), "klyro-worker-abcdef", `${SESSION}\n`, `${SESSION}x`, SESSION.toUpperCase(), `klyro-worker-${"a".repeat(200)}-0a1b2c`, KEY, ""]) expect(name).not.toMatch(WORKER_SESSION);
});
