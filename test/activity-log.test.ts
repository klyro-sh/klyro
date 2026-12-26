import { appendFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ActivityLog, type ActivityEntry, activityLogFile, KEPT_LINES, MAX_ACTIVITY_BYTES } from "../src/activity-log.js";
import { FakeClock, tempDir } from "./helpers.js";

const STOP = { actor: { client: "local-browser", device: "d-1" }, signed: true, action: "postSessionStop", subject: "klyro-worker-o-r-3", ok: true } as const;
const AT = "2026-12-10T12:00:00.000Z";

async function setup() {
  const stateDir = await tempDir();
  const clock = new FakeClock();
  const log = new ActivityLog({ stateDir, clock });
  const lines = async () => (await readFile(log.file, "utf8")).split("\n");
  return { stateDir, clock, log, lines };
}

const line = (n: number, extra: Record<string, unknown> = {}) => JSON.stringify({ at: AT, ...STOP, subject: `s-${n}`, ...extra });
const subjects = (entries: readonly ActivityEntry[]) => entries.map((e) => e.subject);

describe("the activity log", () => {
  it("writes one owner-only line per action, in the documented format", async () => {
    const { stateDir, log } = await setup();
    await log.append(STOP);
    await log.append({ actor: { client: "remote-browser", device: null }, signed: false, action: "postAway", ok: false });
    expect(log.file).toBe(join(stateDir, "activity-log.jsonl"));
    expect(activityLogFile(stateDir)).toBe(log.file);
    expect(await readFile(log.file, "utf8")).toBe(
      `{"at":"${AT}","actor":{"client":"local-browser","device":"d-1"},"signed":true,"action":"postSessionStop","subject":"klyro-worker-o-r-3","ok":true}\n` +
        `{"at":"${AT}","actor":{"client":"remote-browser","device":null},"signed":false,"action":"postAway","ok":false}\n`,
    );
    expect((await stat(log.file)).mode & 0o777).toBe(0o600);
  });

  it("escapes a subject and cuts it to 200 characters", async () => {
    const { log } = await setup();
    await log.append({ ...STOP, subject: `a\u202eb\n${"x".repeat(300)}` });
    const [entry] = await log.read(1);
    expect(entry?.subject).toBe(`a\\u202eb\\u000a${"x".repeat(300)}`.slice(0, 200));
  });

  it("keeps two appends at once as two whole lines", async () => {
    const { log, lines, clock } = await setup();
    await Promise.all([log.append({ ...STOP, subject: "one" }), log.append({ ...STOP, subject: "two" })]);
    expect((await lines()).length).toBe(3);
    // They take turns in this process: neither waits at the lock, whose limit a slow disk could pass.
    expect(clock.sleeps).toEqual([]);
    expect(subjects(await log.read(10)).sort()).toEqual(["one", "two"]);
  });

  it("keeps the newest 2,000 lines in order, owner-only, once the file is past 1 MiB", async () => {
    const { log, lines, stateDir } = await setup();
    const pad = "x".repeat(150);
    const many = Array.from({ length: 5_000 }, (_, i) => line(i, { action: pad.slice(0, 100) }));
    await writeFile(log.file, `${many.join("\n")}\n`);
    expect((await stat(log.file)).size).toBeGreaterThan(MAX_ACTIVITY_BYTES);
    await log.append({ ...STOP, subject: "last" });
    const kept = (await lines()).filter((l) => l !== "");
    expect(kept.length).toBe(KEPT_LINES);
    expect(kept.slice(0, -1)).toEqual(many.slice(-(KEPT_LINES - 1)));
    expect(JSON.parse(kept.at(-1) ?? "")).toMatchObject({ subject: "last" });
    expect((await stat(log.file)).mode & 0o777).toBe(0o600);
    expect(await readdir(stateDir)).toEqual(["activity-log.jsonl"]);
  });

  it("leaves a file of up to 1 MiB whole, however many lines it has", async () => {
    const { log, lines } = await setup();
    const many = Array.from({ length: KEPT_LINES + 500 }, (_, i) => line(i));
    await writeFile(log.file, `${many.join("\n")}\n`);
    expect((await stat(log.file)).size).toBeLessThan(MAX_ACTIVITY_BYTES);
    await log.append(STOP);
    expect((await lines()).length).toBe(KEPT_LINES + 502);
  });

  it("reads the newest first up to its limit, and an absent file as empty", async () => {
    const { log } = await setup();
    expect(await log.read(5)).toEqual([]);
    for (const subject of ["a", "b", "c"]) await log.append({ ...STOP, subject });
    expect(subjects(await log.read(2))).toEqual(["c", "b"]);
    expect(subjects(await log.read(10))).toEqual(["c", "b", "a"]);
    expect(await log.read(0)).toEqual([]);
  });

  it("skips a torn line, an unknown client and an unknown field, and keeps an unknown action", async () => {
    const { log } = await setup();
    const bad = [
      line(1, { actor: { client: "fridge", device: null } }),
      line(2, { note: "x" }),
      line(3, { actor: { client: "cli", device: null, name: "x" } }),
      line(4, { action: "x".repeat(101) }),
      "null",
      "[]",
      '{"at":"2026-12-10T1',
    ];
    await writeFile(log.file, `${[line(0), ...bad, line(9, { action: "cli:track add", actor: { client: "cli", device: null } })].join("\n")}\n`);
    expect(subjects(await log.read(10))).toEqual(["s-9", "s-0"]);
  });

  it("starts a new line after one that a crash or a full disk cut short", async () => {
    const { log } = await setup();
    await log.append({ ...STOP, subject: "before" });
    await appendFile(log.file, '{"at":"2026-');
    await log.append({ ...STOP, subject: "after" });
    expect(subjects(await log.read(10))).toEqual(["after", "before"]);
  });

  it("gives each of two appends at once its own 2 seconds while another process holds the lock", async () => {
    const { log, clock } = await setup();
    await log.append(STOP);
    await writeFile(`${log.file}.lock`, "1\n");
    const start = clock.now();
    const results = await Promise.allSettled([log.append(STOP), log.append(STOP)]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(clock.now() - start).toBe(4_000);
    expect((await log.read(10)).length).toBe(1);
  });

  it("gives up after 2 seconds while another process holds the lock, and writes nothing", async () => {
    const { log, clock } = await setup();
    // A live process that is not this one.
    await writeFile(`${log.file}.lock`, "1\n");
    const start = clock.now();
    await expect(log.append(STOP)).rejects.toThrow(/still holds/);
    expect(clock.now() - start).toBe(2_000);
    expect(await log.read(1)).toEqual([]);
  });

  it("fails, and does not hang, when something else is in the file's place", async () => {
    const { log } = await setup();
    await mkdir(log.file);
    await expect(log.append(STOP)).rejects.toThrow();
  });
});
