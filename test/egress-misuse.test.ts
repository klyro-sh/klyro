import { chmod, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { After } from "../src/clock.js";
import { type MisuseEntry, misuseFile, MisuseRecorder, readMisuses } from "../src/egress/misuse.js";
import { EgressServer } from "../src/egress/serve.js";
import { egressFile } from "../src/egress/session-file.js";
import type { SecretMisuse } from "../src/egress/tls-end.js";
import { writeFileAtomic } from "../src/fsutil.js";
import { content, failure, fakeSources, FakePorts, part, put } from "./egress-serve-fakes.js";
import { FakeClock, tempDir } from "./helpers.js";

const P = 26_001;
const TRACK = "acme/app#1";
const T0 = new FakeClock().now();
const at = (ms: number): string => new Date(T0 + ms).toISOString();
const misuse = (more: Partial<SecretMisuse> = {}): SecretMisuse => ({ secret: "openai", host: "api.example.com", place: "header", ...more });
const entryOf = (session: string, more: Partial<MisuseEntry> = {}): MisuseEntry => ({
  session,
  track: TRACK,
  first: at(0),
  last: at(0),
  secrets: [{ secret: "openai", places: [{ place: "header", host: "api.example.com", count: 1 }] }],
  ...more,
});
const recordOf = (sessions: readonly MisuseEntry[]): string => `${JSON.stringify({ version: 1, sessions })}\n`;
const full = (): MisuseEntry[] => Array.from({ length: 1_000 }, (_, i) => entryOf(`s${i}`));

/** Timers on a fake clock. `armed` holds the length of each one that was set. */
class Timers {
  readonly armed: number[] = [];
  private readonly due = new Set<{ at: number; fn: () => void }>();
  constructor(readonly clock: FakeClock) {}
  readonly after: After = (ms, fn) => {
    this.armed.push(ms);
    const timer = { at: this.clock.now() + ms, fn };
    this.due.add(timer);
    return () => void this.due.delete(timer);
  };
  /** Moves the time, and runs what is due at its own time, with `settle` after each. */
  async advance(ms: number, settle: () => Promise<void>): Promise<void> {
    const end = this.clock.now() + ms;
    for (;;) {
      const [next] = [...this.due].filter((t) => t.at <= end).sort((a, b) => a.at - b.at);
      if (next === undefined) break;
      this.due.delete(next);
      this.clock.time = Math.max(this.clock.time, next.at);
      next.fn();
      await settle();
    }
    this.clock.time = Math.max(this.clock.time, end);
  }
}

async function setup(stateDir?: string) {
  const dir = stateDir ?? (await tempDir());
  const clock = new FakeClock();
  const timers = new Timers(clock);
  const lines: string[] = [];
  /** When each write reached the disk's call. */
  const writes: number[] = [];
  const disk: { error?: Error | undefined } = {};
  const recorder = new MisuseRecorder({
    stateDir: dir,
    clock,
    after: timers.after,
    log: (text) => lines.push(text),
    write: async (file, text) => {
      writes.push(clock.now() - T0);
      if (disk.error !== undefined) throw disk.error;
      await writeFileAtomic(file, text);
    },
  });
  const settle = (): Promise<void> => recorder.settled();
  const record = async (more: Partial<SecretMisuse> = {}, session = "a"): Promise<void> => {
    recorder.record(session, TRACK, misuse(more));
    await settle();
  };
  const advance = (ms: number): Promise<void> => timers.advance(ms, settle);
  return { dir, file: misuseFile(dir), clock, timers, lines, writes, disk, recorder, settle, record, advance, read: () => readMisuses(dir) };
}

describe("the record of misused placeholders", () => {
  it("gets one entry for a session's first misuse, at once, in a file only the owner reads", async () => {
    const w = await setup();
    await w.record();
    expect(await readFile(w.file, "utf8")).toBe(recordOf([entryOf("a")]));
    expect((await stat(w.file)).mode & 0o777).toBe(0o600);
    expect(w.lines).toEqual([]);
  });

  it("counts 501 misuses of two secrets in one entry, each place with its first host, with at most one write in 10 seconds", async () => {
    const w = await setup();
    await w.record({ host: "first.example.com" });
    for (let i = 0; i < 500; i++) {
      const secret = i % 2 === 0 ? "stripe" : "openai";
      await w.record({ secret, place: secret === "stripe" ? "path" : "header", host: `h${i}.example.com` });
      await w.advance(100);
    }
    await w.advance(10_000);
    const [entry, ...others] = await w.read();
    expect(others).toEqual([]);
    expect(entry).toEqual({
      ...entryOf("a"),
      last: at(499 * 100),
      secrets: [
        { secret: "openai", places: [{ place: "header", host: "first.example.com", count: 251 }] },
        { secret: "stripe", places: [{ place: "path", host: "h0.example.com", count: 250 }] },
      ],
    });
    expect(w.writes.slice(0, 2)).toEqual([0, 0]);
    expect(w.writes.length).toBeGreaterThan(4);
    for (let i = 2; i < w.writes.length; i++) expect(w.writes[i]! - w.writes[i - 1]!).toBeGreaterThanOrEqual(10_000);
  });

  it("keeps a later misuse of another kind apart, written at once", async () => {
    const w = await setup();
    await w.record();
    await w.advance(1_000);
    await w.record({ place: "host", host: "evil.test" });
    expect(await w.read()).toEqual([
      entryOf("a", {
        last: at(1_000),
        secrets: [{ secret: "openai", places: [{ place: "header", host: "api.example.com", count: 1 }, { place: "host", host: "evil.test", count: 1 }] }],
      }),
    ]);
  });

  it("goes on with a session's entry in a new process, with the track of the newest misuse", async () => {
    const one = await setup();
    await one.record();
    const two = await setup(one.dir);
    two.clock.advance(60_000);
    two.recorder.record("a", "acme/app#2", misuse());
    await two.settle();
    expect(await two.read()).toEqual([entryOf("a", { track: "acme/app#2", last: at(60_000), secrets: [{ secret: "openai", places: [{ place: "header", host: "api.example.com", count: 2 }] }] })]);
  });

  it("loses no count when two processes add to it one after the other", async () => {
    const one = await setup();
    const two = await setup(one.dir);
    for (const w of [one, two, one, two]) {
      await w.record();
      await w.record({}, "b");
      await w.advance(10_000);
    }
    expect((await one.read()).map(({ session, secrets }) => [session, secrets[0]!.places[0]!.count])).toEqual([["a", 4], ["b", 4]]);
  });

  it("starts a removed entry again with only what was not written, and with a later first", async () => {
    const w = await setup();
    await w.record();
    await w.record();
    await unlink(w.file);
    await w.advance(10_000);
    // Counted in the same millisecond as the removed entry's first.
    expect(await w.read()).toEqual([entryOf("a", { first: at(1), last: at(1) })]);
    await unlink(w.file);
    await w.advance(10_000);
    await w.record({ host: "other.example.com" });
    expect(await w.read()).toEqual([entryOf("a", { first: at(20_000), last: at(20_000), secrets: [{ secret: "openai", places: [{ place: "header", host: "other.example.com", count: 1 }] }] })]);
  });

  it("takes no new session once it has 1,000, says so once, and goes on counting those it has", async () => {
    const w = await setup();
    await writeFile(w.file, recordOf(full()));
    for (let i = 0; i < 500; i++) {
      await w.record({ place: "host" }, `new${i}`);
      await w.advance(20);
    }
    expect(w.timers.armed.length).toBeLessThanOrEqual(2);
    await w.advance(10_000);
    await w.record({}, "s7");
    await w.advance(10_000);
    const entries = await w.read();
    expect(entries).toHaveLength(1_000);
    expect(entries.filter(({ secrets }) => secrets[0]!.places[0]!.count !== 1)).toEqual([entryOf("s7", { last: entries[7]!.last, secrets: [{ secret: "openai", places: [{ place: "header", host: "api.example.com", count: 2 }] }] })]);
    expect(w.lines).toEqual(["misuse.json is full with 1000 sessions, so the misused placeholders of any other session are only in this log"]);
  });

  it("takes no 51st secret into an entry, and stays a file it can read", async () => {
    const w = await setup();
    for (let i = 0; i < 52; i++) w.recorder.record("a", TRACK, misuse({ secret: `s${i}`, host: "h".repeat(400) }));
    await w.settle();
    await w.advance(10_000);
    await w.record({ secret: "s51" });
    const [entry] = await w.read();
    expect(entry?.secrets).toHaveLength(50);
    expect(w.lines).toEqual(["a: its entry in misuse.json is full with 50 secrets, so the misused placeholders of any other secret are only in this log"]);
  });
});

describe("a record that cannot be written", () => {
  const BROKEN: [string, string, string][] = [
    ["is no JSON", "MARKER", "NOT_JSON"],
    ["has an unknown field", JSON.stringify({ version: 1, sessions: [], MARKER: 1 }), "BAD_FIELDS"],
    ["has an entry that breaks a rule", recordOf([entryOf("a", { track: "MARKER" })]), "BAD_FIELDS"],
  ];
  it.each(BROKEN)("stays as it is while it %s, with one line in the log, and gets the misuse once it is good", async (_what, text, code) => {
    const w = await setup();
    await writeFile(w.file, text);
    await w.record({ host: "MARKER.example.com" });
    await w.advance(35_000);
    expect(await readFile(w.file, "utf8")).toBe(text);
    expect(w.lines).toEqual([`misused placeholders cannot be written to misuse.json, and are kept in memory until they can: ${code}`]);
    await writeFile(w.file, recordOf([entryOf("b")]));
    await w.advance(10_000);
    expect((await w.read()).map(({ session, first }) => [session, first])).toEqual([["b", at(0)], ["a", at(0)]]);
    // It can go wrong again, which is a new line.
    await writeFile(w.file, text);
    await w.record({ place: "host" });
    expect(w.lines).toHaveLength(2);
  });

  it.skipIf(process.getuid?.() === 0)("stays as it is while it cannot be opened, and gets the misuse once it can", async () => {
    const w = await setup();
    const text = recordOf([entryOf("b")]);
    await writeFile(w.file, text);
    await chmod(w.file, 0o000);
    await w.record();
    await w.advance(25_000);
    expect(w.lines).toEqual(["misused placeholders cannot be written to misuse.json, and are kept in memory until they can: EACCES"]);
    await chmod(w.file, 0o600);
    expect(await readFile(w.file, "utf8")).toBe(text);
    await w.advance(10_000);
    expect((await w.read()).map(({ session }) => session)).toEqual(["b", "a"]);
  });

  it("is tried at most twice for 500 misuses in 10 seconds, also when they are new", async () => {
    const w = await setup();
    await writeFile(w.file, "{");
    for (let i = 0; i < 500; i++) {
      await w.record({ secret: `s${i % 40}` });
      await w.advance(20);
    }
    expect(w.timers.armed.length).toBeLessThanOrEqual(2);
    expect(await readFile(w.file, "utf8")).toBe("{");
  });

  it("keeps the counts of a failed write together with those that came meanwhile", async () => {
    const w = await setup();
    w.disk.error = failure("ENOSPC");
    w.recorder.record("a", TRACK, misuse({ host: "first.example.com" }));
    while (w.writes.length === 0) await turn();
    w.recorder.record("a", TRACK, misuse());
    await w.settle();
    expect(w.lines).toEqual(["misused placeholders cannot be written to misuse.json, and are kept in memory until they can: ENOSPC"]);
    w.disk.error = undefined;
    await w.advance(10_000);
    expect(await w.read()).toEqual([entryOf("a", { secrets: [{ secret: "openai", places: [{ place: "header", host: "first.example.com", count: 2 }] }] })]);
  });

  it("is written after a held lock is free, with no new misuse", async () => {
    const w = await setup();
    await writeFile(`${w.file}.lock`, `${process.pid}\n`);
    await w.record();
    expect(w.clock.now() - T0).toBeLessThanOrEqual(5_000);
    expect(w.lines).toEqual(["misused placeholders cannot be written to misuse.json, and are kept in memory until they can: LOCKED"]);
    expect(await w.read()).toEqual([]);
    await unlink(`${w.file}.lock`);
    await w.advance(10_000);
    expect(await w.read()).toEqual([entryOf("a")]);
  });
});

describe("klyro egress serve", () => {
  async function serving() {
    const stateDir = await tempDir();
    const clock = new FakeClock();
    const timers = new Timers(clock);
    const lines: string[] = [];
    const ports = new FakePorts();
    const server = new EgressServer({ stateDir, clock, write: (text) => lines.push(text), sources: fakeSources(), start: ports.start, after: timers.after, readAuthorities: () => [] });
    await put(stateDir, "a", content("a", P, { secrets: part({ names: ["openai", "stripe"] }) }));
    await server.scan();
    const report = ports.open.get(P)!.secrets!.onMisuse!;
    const settle = (): Promise<void> => server.misuses.settled();
    /** Ends the server, moving the time only when it waits for it; gives the milliseconds that took. With `lockHeld` the time moves also while a write waits. */
    const shutdown = async ({ lockHeld = false } = {}): Promise<number> => {
      const from = clock.now();
      let done = false;
      const ending = server.shutdown().then(() => (done = true));
      while (!done) {
        for (let i = 0; i < 200 && !done; i++) await turn();
        // A real write can take longer than those turns on a slow disk, and the server's one second for it
        // must not pass meanwhile. A write that waits for a held lock ends only when the time moves.
        if (!done && !lockHeld) await settle();
        if (!done) await timers.advance(100, async () => {});
      }
      await ending;
      return clock.now() - from;
    };
    return { stateDir, clock, timers, lines, ports, server, report, settle, shutdown, file: misuseFile(stateDir), counts: async () => (await readMisuses(stateDir)).flatMap((e) => e.secrets.flatMap((s) => s.places.map((p) => [e.track, s.secret, p.place, p.count]))) };
  }

  it("records a misuse whose line the log leaves out", async () => {
    const w = await serving();
    for (let i = 0; i < 25; i++) w.report(misuse({ host: `h${i}.example.com` }));
    w.report(misuse({ place: "body" }));
    await w.settle();
    await w.timers.advance(10_000, w.settle);
    expect(w.lines.filter((line) => line.includes("misused"))).toHaveLength(20);
    expect(await w.counts()).toEqual([[TRACK, "openai", "header", 25], [TRACK, "openai", "body", 1]]);
  });

  it("scans on while the lock is held, and writes later, also when the session's file is gone", async () => {
    const w = await serving();
    w.clock.standStill();
    await writeFile(`${w.file}.lock`, `${process.pid}\n`);
    w.report(misuse());
    await rm(egressFile(w.stateDir, "a"));
    await w.server.scan();
    expect(w.ports.ports()).toEqual([]);
    expect(w.clock.now()).toBe(T0);
    await unlink(`${w.file}.lock`);
    await w.settle();
    expect(await w.counts()).toEqual([[TRACK, "openai", "header", 1]]);
  });

  it("prints a broken record once over many scans, and writes to it once it is good, though the session's file is gone", async () => {
    const w = await serving();
    await writeFile(w.file, "MARKER");
    w.report(misuse());
    await w.settle();
    await rm(egressFile(w.stateDir, "a"));
    for (let i = 0; i < 30; i++) {
      await w.server.scan();
      await w.timers.advance(1_000, w.settle);
    }
    expect(w.lines.filter((line) => line.includes("misuse.json"))).toHaveLength(1);
    expect(w.lines.join("")).not.toContain("MARKER");
    expect(w.ports.ports()).toEqual([]);
    await unlink(w.file);
    await w.timers.advance(10_000, w.settle);
    expect(await w.counts()).toEqual([[TRACK, "openai", "header", 1]]);
  });

  it("writes what it counted before the end although a close hangs", async () => {
    const w = await serving();
    w.report(misuse());
    await w.settle();
    w.report(misuse());
    w.ports.hanging.add(P);
    expect(await w.shutdown()).toBeLessThanOrEqual(3_000);
    expect(await w.counts()).toEqual([[TRACK, "openai", "header", 2]]);
  });

  it("writes a misuse that comes during a close that settles", async () => {
    const w = await serving();
    w.ports.closing.set(P, () => w.report(misuse({ place: "host" })));
    await w.shutdown();
    expect(await w.counts()).toEqual([[TRACK, "openai", "host", 1]]);
  });

  it.each([false, true])("ends within 3 seconds with a held lock, and writes nothing after that (a close hangs: %s)", async (hangs) => {
    const w = await serving();
    w.clock.standStill();
    await writeFile(`${w.file}.lock`, `${process.pid}\n`);
    w.report(misuse());
    if (hangs) w.ports.hanging.add(P);
    expect(await w.shutdown({ lockHeld: true })).toBeLessThanOrEqual(hangs ? 3_000 : 1_000);
    await unlink(`${w.file}.lock`);
    await w.settle();
    expect(await w.counts()).toEqual([]);
  });

  it("puts only the host of a request in the file, and none of it in the recorder's lines", async () => {
    const w = await serving();
    await writeFile(w.file, "{");
    w.report({ ...misuse({ host: "HOST-MARKER.example.com" }), path: "/PATH-MARKER?q=QUERY-MARKER", value: "VALUE-MARKER" } as SecretMisuse);
    await w.settle();
    expect(w.lines.filter((line) => line.includes("misuse.json")).join("")).not.toContain("MARKER");
    await unlink(w.file);
    await w.timers.advance(10_000, w.settle);
    expect((await readFile(join(w.stateDir, "misuse.json"), "utf8")).match(/[A-Z]+-MARKER/g)).toEqual(["HOST-MARKER"]);
  });
});
