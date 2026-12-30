import { chmod, mkdir, open, readFile, rename, symlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { DAY } from "../src/clock.js";
import { parseConfig } from "../src/config.js";
import { codexWeeklyUsage } from "../src/runtimes/codex/weekly-usage.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { TRANSCRIPT_SCAN_BYTES, type TranscriptFileSystem } from "../src/runtimes/last-entry.js";
import { tempDir } from "./helpers.js";

/** The weekly usage in Codex's session files (klyro-sh/klyro#1242). */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOON = Date.UTC(2026, 11, 10, 12);
const NOW = NOON + 3 * HOUR;
const RESET = NOON + 3 * DAY;
const WEEK = 10_080;

const uuid = (n: number) => `01990000-0000-7000-9000-${String(n).padStart(12, "0")}`;
const line = (type: string, payload: object, at = NOON) => `${JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload })}\n`;
const meta = (id: string) => line("session_meta", { session_id: id, id, cwd: "/workspace/project" });
const windowOf = (percent: unknown, minutes: unknown = WEEK, resetsAt = RESET) => ({ used_percent: percent, window_minutes: minutes, resets_at: resetsAt / 1_000 });
const FIVE_HOURS = windowOf(77, 300, NOON + 4 * HOUR);
const event = (limits: unknown, at = NOON) => line("event_msg", { type: "token_count", info: null, rate_limits: limits }, at);
/** A line with the week in `secondary`, as an account with both limits has it. */
const weekly = (percent: unknown, at = NOON, resetsAt = RESET) => event({ limit_id: "codex", primary: FIVE_HOURS, secondary: windowOf(percent, WEEK, resetsAt) }, at);

let state: string;
let home: string;
let opened: string[];

const counting: TranscriptFileSystem = {
  open: (path, flags) => {
    opened.push(path);
    return open(path, flags);
  },
};
const read = (now = NOW) => codexWeeklyUsage(state, now, counting);

beforeEach(async () => {
  state = join(await tempDir(), "state");
  home = join(state, "codex-home");
  opened = [];
  await mkdir(join(home, "sessions"), { recursive: true });
  await writeFile(join(home, "auth.json"), weekly(99));
});

/** Writes the `n`th session file, last changed at `modified`, with `text` after its first line. */
async function put(n: number, text: string, { day = "2026/12/10", first = meta(uuid(n)), modified = NOW } = {}): Promise<string> {
  const file = join(home, "sessions", day, `rollout-2026-12-10T12-00-00-${uuid(n)}.jsonl`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, first + text);
  await utimes(file, modified / 1_000, modified / 1_000);
  return file;
}

describe("the weekly window of a line", () => {
  it.each([
    ["the week in secondary and five hours in primary", { limit_id: "codex", primary: FIVE_HOURS, secondary: windowOf(41.5) }],
    ["the week in primary", { limit_id: "codex", primary: windowOf(41.5), secondary: null }],
    ["no limit_id", { primary: FIVE_HOURS, secondary: windowOf(41.5) }],
    ["limit_id null", { limit_id: null, primary: FIVE_HOURS, secondary: windowOf(41.5) }],
    ["two weekly windows, where primary counts", { limit_id: "codex", primary: windowOf(41.5), secondary: windowOf(80) }],
    ["a window of 9576 minutes", { primary: windowOf(41.5, 9_576), secondary: null }],
    ["a window of 10584 minutes", { primary: windowOf(41.5, 10_584), secondary: null }],
  ])("is read from %s", async (_, limits) => {
    await put(1, event(limits, NOON + MINUTE));
    expect(await read()).toEqual({ usedPercent: 41.5, resetsAt: RESET, at: NOON + MINUTE });
  });

  it.each([0, 100, 104.5])("keeps a percentage of %d as Codex reports it", async (percent) => {
    await put(1, weekly(percent));
    expect(await read()).toEqual({ usedPercent: percent, resetsAt: RESET, at: NOON });
  });

  it.each([
    ["rate_limits null", event(null)],
    ["both windows null", event({ limit_id: "codex", primary: null, secondary: null })],
    ["only a five-hour window", event({ limit_id: "codex", primary: FIVE_HOURS, secondary: null })],
    ["only a 30-day window", event({ limit_id: "codex", primary: windowOf(5, 43_200), secondary: null })],
    ["window_minutes null", event({ limit_id: "codex", primary: windowOf(5, null), secondary: null })],
    ["only another limit_id", event({ limit_id: "codex_other", primary: windowOf(5), secondary: null })],
    ["a window of 9575 minutes", event({ primary: windowOf(5, 9_575), secondary: null })],
    ["a window of 10585 minutes", event({ primary: windowOf(5, 10_585), secondary: null })],
    ["no token_count", line("event_msg", { type: "task_complete" })],
  ])("is not known with %s", async (_, text) => {
    await put(1, text);
    expect(await read()).toBeUndefined();
    expect(opened).toHaveLength(1);
  });

  it.each(["session", "compaction"])("is not in the sample %s", async (name) => {
    const text = await readFile(join(import.meta.dirname, "fixtures", "codex", `${name}-0.180.0.jsonl`), "utf8");
    const file = await put(1, text);
    expect(await read()).toBeUndefined();
    expect(opened).toEqual([file]);
  });

  it.each([
    ["a line that is cut off", weekly(99, NOON + MINUTE).slice(0, -20)],
    ["a line that is no JSON", "token_count 99%\n"],
    ["null limits", event(null, NOON + MINUTE)],
    ["another limit_id", event({ limit_id: "codex_other", primary: windowOf(99), secondary: null }, NOON + MINUTE)],
    ["a line of a second after now", weekly(99, NOW + 1_000)],
    ["a tool's output that quotes such a line", line("response_item", { type: "function_call_output", call_id: "c", output: weekly(99, NOON + MINUTE) }, NOON + MINUTE)],
    ["another event with rate_limits", line("event_msg", { type: "agent_message", rate_limits: { primary: windowOf(99), secondary: null } }, NOON + MINUTE)],
  ])("stays that of the good line before %s", async (_, text) => {
    await put(1, weekly(40) + text);
    expect(await read()).toEqual({ usedPercent: 40, resetsAt: RESET, at: NOON });
  });

  const LATER = NOON + MINUTE;
  const lastWindow = (window: object) => event({ limit_id: "codex", primary: window, secondary: null }, LATER);
  it.each([
    ["a negative percentage", weekly(-1, LATER)],
    ["a percentage that is a string", weekly("41", LATER)],
    ["a percentage that is not finite", weekly(41, LATER).replace('"used_percent":41', '"used_percent":1e999')],
    ["a reset that has passed", weekly(41, LATER, NOW)],
    ["no reset", lastWindow({ used_percent: 41, window_minutes: WEEK })],
    ["a reset of null", lastWindow({ used_percent: 41, window_minutes: WEEK, resets_at: null })],
    ["a reset more than 8 days ahead", weekly(41, LATER, NOW + 8 * DAY + 1_000)],
    ["no timestamp", weekly(41, LATER).replace(/"timestamp":"[^"]*",/, "")],
    ["a timestamp that is no time", weekly(41, LATER).replace(/"timestamp":"[^"]*"/, '"timestamp":"soon"')],
  ])("counts for nothing when the last has %s, whatever an older line says", async (_, text) => {
    const file = await put(1, weekly(40));
    expect(await read()).toMatchObject({ usedPercent: 40 });
    await writeFile(file, meta(uuid(1)) + weekly(40) + text);
    await utimes(file, NOW / 1_000, NOW / 1_000);
    expect(await read()).toBeUndefined();
  });
});

describe("the answer of several files", () => {
  const both = async (one: string, two: string) => {
    await put(1, one);
    await put(2, two);
    return read();
  };
  const OTHER = RESET + DAY;

  it("is the highest percentage within an hour of the newest line, also with another reset", async () => {
    expect(await both(weekly(40), weekly(5, NOON + HOUR, OTHER))).toEqual({ usedPercent: 40, resetsAt: RESET, at: NOON });
  });

  it("leaves out a line of another reset that is more than an hour older", async () => {
    expect(await both(weekly(40), weekly(5, NOON + 61 * MINUTE, OTHER))).toEqual({ usedPercent: 5, resetsAt: OTHER, at: NOON + 61 * MINUTE });
  });

  it("keeps an older, higher percentage of the same week", async () => {
    expect(await both(weekly(40), weekly(20, NOON + 90 * MINUTE))).toEqual({ usedPercent: 40, resetsAt: RESET, at: NOON });
  });

  it("takes resets of up to 10 minutes apart as the same week", async () => {
    expect(await both(weekly(40), weekly(20, NOON + 90 * MINUTE, RESET + 10 * MINUTE))).toMatchObject({ usedPercent: 40 });
    expect(await both(weekly(40), weekly(20, NOON + 90 * MINUTE, RESET + 11 * MINUTE))).toMatchObject({ usedPercent: 20 });
  });

  it("has the newer time of the same percentage", async () => {
    expect(await both(weekly(40), weekly(40, NOON + 30 * MINUTE))).toEqual({ usedPercent: 40, resetsAt: RESET, at: NOON + 30 * MINUTE });
  });

  it("leaves out a newer line whose reset has passed", async () => {
    expect(await both(weekly(90, NOON + 2 * HOUR, NOON + 150 * MINUTE), weekly(3, NOON + 30 * MINUTE))).toEqual({ usedPercent: 3, resetsAt: RESET, at: NOON + 30 * MINUTE });
  });
});

describe("the files that are read", () => {
  it("are none without a codex-home, a sessions folder or a session file", async () => {
    expect(await read()).toBeUndefined();
    expect(await codexWeeklyUsage(home, NOW, counting)).toBeUndefined();
    await rename(join(home, "sessions"), join(home, "elsewhere"));
    expect(await read()).toBeUndefined();
    expect(opened).toEqual([]);
  });

  it("are the 20 modified last", async () => {
    const files: string[] = [];
    // The oldest five hold the highest numbers and sort last by name.
    for (let n = 1; n <= 25; n++) files.push(await put(n, weekly(n), { modified: NOW - n * MINUTE }));
    expect(await read()).toMatchObject({ usedPercent: 20 });
    expect(new Set(opened)).toEqual(new Set(files.slice(0, 20)));
  });

  it("are none changed more than 8 days ago", async () => {
    await put(1, weekly(40), { modified: NOW - 9 * DAY });
    expect(await read()).toBeUndefined();
    expect(opened).toEqual([]);
  });

  it("are found in an old date folder too, where a resumed session writes on", async () => {
    await put(1, weekly(40), { day: "2026/09/01" });
    expect(await read()).toMatchObject({ usedPercent: 40 });
  });

  it("are read back no further than TRANSCRIPT_SCAN_BYTES", async () => {
    const pad = (length: number) => line("response_item", { type: "message", text: "z".repeat(length) });
    await put(1, weekly(40) + pad(TRANSCRIPT_SCAN_BYTES));
    expect(await read()).toBeUndefined();
    await put(1, weekly(40) + pad(TRANSCRIPT_SCAN_BYTES - 1_000));
    expect(await read()).toMatchObject({ usedPercent: 40 });
  });

  it("are no links, nothing under a linked folder, and not the sign-in", async () => {
    const outside = await put(1, weekly(99), { day: "../outside/10" });
    const folder = join(home, "sessions", "2026", "12");
    await mkdir(join(folder, "11"), { recursive: true });
    await symlink(outside, join(folder, "11", basename(outside)));
    await symlink(dirname(outside), join(folder, "10"));
    expect(await read()).toBeUndefined();
    expect(opened).toEqual([]);
    const good = await put(2, weekly(40), { day: "2026/12/12" });
    expect(await read()).toMatchObject({ usedPercent: 40 });
    expect(new Set(opened)).toEqual(new Set([good]));
  });

  it("count only when the first line names their thread", async () => {
    const file = await put(1, weekly(40), { first: meta(uuid(2)) });
    expect(await read()).toBeUndefined();
    expect(opened).toContain(file);
  });
});

describe("what cannot be read", () => {
  it("fails the call when it is the sessions folder, with the code and no path", async () => {
    await rename(join(home, "sessions"), join(home, "elsewhere"));
    await writeFile(join(home, "sessions"), "");
    const error: unknown = await read().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Codex's sessions folder cannot be read (ENOTDIR)");
    expect((error as Error).cause).toBeUndefined();
  });

  it("is passed over when it is a session file or a date folder", async () => {
    await put(1, weekly(40));
    const file = await put(2, weekly(90), { day: "2026/12/11" });
    const folder = dirname(await put(3, weekly(95), { day: "2026/12/12" }));
    expect(await read()).toMatchObject({ usedPercent: 95 });
    // An open that fails and a folder without permissions; root would list the latter all the same.
    const refusing: TranscriptFileSystem = {
      open: async (path, flags) => {
        if (path === file) throw Object.assign(new Error("refused"), { code: "EACCES" });
        return open(path, flags);
      },
    };
    await chmod(folder, 0o000);
    try {
      if (process.getuid?.() !== 0) expect(await codexWeeklyUsage(state, NOW, refusing)).toMatchObject({ usedPercent: 40 });
    } finally {
      await chmod(folder, 0o700);
    }
  });
});

describe("weeklyUsage of a codex runtime", () => {
  const localModel = { baseUrl: "http://127.0.0.1:11434/v1", model: "tiny", contextTokens: 65_536 };
  const config = parseConfig({ runtimes: { cx: { kind: "codex" }, desk: { kind: "codex", localModel } } });

  it.each(["cx", "desk"])("reads the session files, on %s", async (id) => {
    await put(1, weekly(40));
    expect(await resolveRuntime(config, id).weeklyUsage?.(state, NOW)).toEqual({ usedPercent: 40, resetsAt: RESET, at: NOON });
  });
});
