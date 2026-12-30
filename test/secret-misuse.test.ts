import { chmod, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type MisuseEntry, misuseFile } from "../src/egress/misuse.js";
import { EventBus } from "../src/events/bus.js";
import { Clerk, type ClerkDeps } from "../src/pipeline/clerk.js";
import { ClerkStateStore } from "../src/pipeline/state.js";
import { formatTicketRef, parseTicketRef } from "../src/refs.js";
import { DEFAULT_SWITCHES, type TrackEntry } from "../src/tracks/registry.js";
import { FakeClock, tempDir } from "./helpers.js";

const DAY_MS = 24 * 60 * 60_000;
/** Registered with capitals; the record has a track as `ticketIdentity` gives it. */
const TRACK = "Acme/App#1";
const SESSION = "klyro-worker-1";

type Places = MisuseEntry["secrets"][number]["places"];
type Place = Places[number]["place"];
const places = (...names: Place[]): Places => names.map((place) => ({ place, host: "HOST-MARKER.example.com", count: 1 }));
const secrets = (of: Record<string, Place[]>): MisuseEntry["secrets"] => Object.entries(of).map(([secret, names]) => ({ secret, places: places(...names) }));
const entry = (of: Record<string, Place[]>, more: Partial<MisuseEntry> = {}): MisuseEntry => ({
  session: SESSION,
  track: "acme/app#1",
  first: "2026-12-10T12:00:00.000Z",
  last: "2026-12-10T12:00:00.000Z",
  secrets: secrets(of),
  ...more,
});

const HOST_WORDS = "for a host that is not the secret's, or after the owner removed the secret";
const text = (secret: string, words: string, more = ""): string => `${SESSION} used the placeholder of the secret ${secret} ${words}. Klyro's egress proxy stopped the request.${more}`;

/** A clerk with one track, whose record of misuses a test writes. */
async function world(paused = false) {
  const dir = await tempDir();
  const clock = new FakeClock();
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const state = new ClerkStateStore(join(dir, "clerk.json"));
  const host = { down: false };
  const listed = { sessions: [{ record: { name: SESSION, ref: "acme/app#7", role: "worker", track: TRACK }, state: "gone" }] as unknown[] };
  const never = async (): Promise<never> => {
    throw new Error("not in tests");
  };
  const registered: TrackEntry = { ref: parseTicketRef(TRACK), addedAt: new Date(0).toISOString(), switches: { ...DEFAULT_SWITCHES, paused, readyFloor: 0 }, gateSources: {} as TrackEntry["gateSources"] };
  const deps: ClerkDeps = {
    tracks: {
      readTrustedConversation: () => Promise.reject(new Error("not in tests")),
      read: async (ref) => ({ track: { ref, title: "", url: "", closed: false, labelled: true, tickets: [], ticketsTruncated: false, fetchedAt: "" }, fresh: true }),
      readTicket: never,
      setStatus: async () => {},
      readBrief: never,
      readResult: async () => undefined,
    },
    registry: { list: async () => [registered] },
    sessions: { list: async () => listed.sessions } as unknown as ClerkDeps["sessions"],
    events,
    pulls: {
      linked: async () => [],
      merge: async () => {},
      closeIssue: async () => {},
      viewer: async () => {
        if (host.down) throw new Error("no network");
        return "owner";
      },
      body: async () => "",
    },
    state,
    stateDir: dir,
    clock,
    budgetGuardPercent: 20,
  };
  const run = async (after = 10 * 60_000, dryRun = false) => {
    clock.advance(after);
    return new Clerk({ ...deps, dryRun }).run();
  };
  const put = (...sessions: MisuseEntry[]): Promise<void> => writeFile(misuseFile(dir), JSON.stringify({ version: 1, sessions }));
  const log = async (track = TRACK) => (await events.read(parseTicketRef(track))).filter((e) => e.type === "secret-misuse");
  const details = async () => (await log()).map((e) => e.detail);
  const keys = async () => Object.keys((await state.read()).sent).filter((k) => k.startsWith("secret-misuse:"));
  return { dir, clock, state, host, listed, run, put, log, details, keys };
}

describe("secret-misuse", () => {
  it("tells the track's manager once of an entry, with its session and ticket", async () => {
    const w = await world();
    await w.put(entry({ openai: ["header"] }));
    expect((await w.run()).events).toBe(1);
    await w.run();
    const all = await w.log();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ type: "secret-misuse", track: formatTicketRef(parseTicketRef(TRACK)), session: SESSION, ticket: "acme/app#7", detail: text("openai", "in a wrong header, or not as its header's whole value") });
    expect(JSON.stringify(all)).not.toContain("MARKER");
  });

  it("has no ticket when the session is not listed any more", async () => {
    const w = await world();
    w.listed.sessions = [];
    await w.put(entry({ openai: ["header"] }));
    await w.run();
    expect((await w.log())[0]).not.toHaveProperty("ticket");
  });

  it.each<[Place, string]>([
    ["plain", "in a request without TLS"],
    ["host", HOST_WORDS],
    ["path", "in a path"],
    ["query", "in a query"],
    ["body", "in a body"],
  ])("says where a placeholder stood: %s", async (place, words) => {
    const w = await world();
    await w.put(entry({ openai: [place] }));
    await w.run();
    expect(await w.details()).toEqual([text("openai", words)]);
  });

  it("sends one more for each further host or plain, five in all, and none after that, also after 60 days", async () => {
    const w = await world();
    await w.put(entry({ openai: ["header"] }));
    await w.run();
    await w.put(entry({ openai: ["header", "path", "host"] }));
    await w.run();
    await w.run();
    expect((await w.details()).slice(1)).toEqual([text("openai", HOST_WORDS)]);
    await w.put(entry({ openai: ["header", "path", "host"], stripe: ["host"] }));
    await w.run();
    expect((await w.details()).slice(2)).toEqual([text("stripe", HOST_WORDS, " The record names 1 more secret.")]);
    const many = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`s${i}`, ["host", "plain"] as Place[]]));
    const grown = entry({ openai: ["header", "path", "host"], stripe: ["host"], ...many });
    await w.put(grown);
    await w.run();
    expect(await w.details()).toHaveLength(5);
    for (const secret of grown.secrets) for (const place of secret.places) place.count += 500;
    await w.put(grown);
    for (let day = 0; day < 60; day++) await w.run(DAY_MS);
    expect(await w.details()).toHaveLength(5);
  });

  it("names a host first, then a plain one, else the first in the record", async () => {
    for (const [of, secret, words, more] of [
      [{ a: ["header"], b: ["plain"], c: ["path", "host"] }, "c", HOST_WORDS, "2 more secrets"],
      [{ a: ["header"], b: ["path", "plain"] }, "b", "in a request without TLS", "1 more secret"],
      [{ a: ["query", "body"], b: ["path"] }, "a", "in a query", "1 more secret"],
    ] as [Record<string, Place[]>, string, string, string][]) {
      const w = await world();
      await w.put(entry(of));
      await w.run();
      const [first] = await w.details();
      expect(first).toBe(text(secret, words, ` The record names ${more}.`));
    }
    const w = await world();
    await w.put(entry({ a: ["header"], b: ["host"] }));
    await w.run();
    expect(await w.details()).toHaveLength(1);
  });

  it("sends again for a new entry of the same session, also when no run came between, and forgets the old one", async () => {
    const w = await world();
    await w.put(entry({ openai: ["header"] }));
    await w.run();
    await w.put(entry({ openai: ["header"] }, { first: "2026-12-10T12:00:00.001Z" }));
    await w.run();
    expect(await w.details()).toHaveLength(2);
    expect(await w.keys()).toEqual([`secret-misuse:${SESSION}:2026-12-10T12:00:00.001Z:openai:header`]);
    await unlink(misuseFile(w.dir));
    await w.run();
    expect(await w.keys()).toEqual([]);
  });

  it("sends nothing while the record cannot be read, says so by its code, and sends no old entry again after 60 days of that", async () => {
    const w = await world();
    await w.put(entry({ openai: ["header"] }));
    await w.run();
    await writeFile(misuseFile(w.dir), "MARKER");
    for (let day = 0; day < 60; day++) {
      const { notes } = await w.run(DAY_MS);
      expect(notes).toEqual(["misuse.json could not be read (NOT_JSON); no secret-misuse event is sent until it can"]);
    }
    await w.put(entry({ openai: ["header"] }));
    await w.run();
    expect(await w.details()).toHaveLength(1);
  });

  it("sends no old entry again when the state is saved before the step, after a month without a run", async () => {
    const w = await world();
    await w.put(entry({ openai: ["header", "host"] }));
    await w.run();
    w.clock.advance(31 * DAY_MS);
    // As an approval by hand saves it, or an earlier step of the run.
    await w.state.write(await w.state.read(), w.clock.now());
    await w.run();
    expect(await w.details()).toHaveLength(1);
  });

  it.skipIf(process.getuid?.() === 0)("says EACCES for a file it may not open", async () => {
    const w = await world();
    await w.put(entry({ openai: ["header"] }));
    await chmod(misuseFile(w.dir), 0o000);
    expect((await w.run()).notes).toEqual(["misuse.json could not be read (EACCES); no secret-misuse event is sent until it can"]);
  });

  it("is sent while GitHub cannot be reached, and for a paused track", async () => {
    const offline = await world();
    offline.host.down = true;
    const paused = await world(true);
    for (const w of [offline, paused]) {
      await w.put(entry({ openai: ["header"] }));
      await w.run();
      expect(await w.details()).toHaveLength(1);
    }
  });

  it("is neither sent nor marked in a dry run", async () => {
    const w = await world();
    await w.put(entry({ openai: ["header"] }));
    await w.run(0, true);
    expect(await w.details()).toEqual([]);
    expect(await readdir(w.dir)).not.toContain("clerk.json");
    await w.run();
    const before = await readFile(join(w.dir, "clerk.json"), "utf8");
    await w.put(entry({ openai: ["header", "host"] }));
    await w.run(0, true);
    expect(await readFile(join(w.dir, "clerk.json"), "utf8")).toBe(before);
    expect(await w.details()).toHaveLength(1);
  });

  it("is not sent for a track that is not registered", async () => {
    const w = await world();
    await w.put(entry({ openai: ["host"] }, { track: "acme/other#1" }));
    expect((await w.run()).events).toBe(0);
    expect(await w.log("acme/other#1")).toEqual([]);
    expect(await w.keys()).toEqual([]);
  });
});
