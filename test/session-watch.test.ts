import { execFileSync } from "node:child_process";
import { appendFile, mkdir, open, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { EventBus } from "../src/events/bus.js";
import { asksInChat } from "../src/plugin/chat-question.js";
import { runFastHook } from "../src/plugin/fast-hooks.js";
import { ACTIVITY_HOOKS, runActivityHook } from "../src/plugin/activity-hook.js";
import { guardBash } from "../src/plugin/hooks.js";
import {
  type ActivityRecord,
  activityFile,
  deriveActivity,
  QUIET_MS,
  RECORD_TOLERANCE_MS,
  readActivity,
  recordActivity,
  screenChangedAt,
  screenDigest,
} from "../src/sessions/activity.js";
import { menuOptions } from "../src/runtimes/claude-code/screen.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SessionService } from "../src/sessions/service.js";
import type { TmuxSession } from "../src/sessions/tmux.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { claudeTranscripts, lastEntryAt, runningBackgroundShells } from "../src/runtimes/claude-code/transcripts.js";
import { TRANSCRIPT_SCAN_BYTES, type TranscriptFileSystem } from "../src/runtimes/last-entry.js";
import { activityText, duration } from "../src/web/shared.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

/** The Claude source's `lastWorkAt`: the session's own transcript and its helpers'. */
const transcriptWrittenAt = (path: string) => claudeTranscripts({}, "/home/owner").lastWorkAt(path);

const T0 = Date.parse("2026-12-10T12:00:00Z");
const MIN = 60_000;

/** One synthetic transcript line, newline included. */
function entry(type: string, at: number, extra: object = {}): string {
  return `${JSON.stringify({ type, timestamp: new Date(at).toISOString(), ...extra })}\n`;
}

function rec(event: ActivityRecord["event"], at: number, extra: Partial<ActivityRecord> = {}): ActivityRecord {
  return { event, at: new Date(at).toISOString(), ...extra };
}

describe("deriveActivity", () => {
  const base = { tmux: "running" as const, startedAt: T0 - 60 * MIN };

  it("is working while the transcript moves and no wait is newer", () => {
    expect(deriveActivity({ ...base, transcriptAt: T0 - MIN, now: T0 })).toEqual({ state: "working", since: T0 - MIN });
    // An old wait the transcript has since passed no longer counts.
    const old = rec("notification", T0 - 5 * MIN, { notificationType: "permission_prompt" });
    expect(deriveActivity({ ...base, record: old, transcriptAt: T0 - 5 * MIN + RECORD_TOLERANCE_MS + 1, now: T0 }).state).toBe("working");
  });

  it("goes quiet only past QUIET_MS without a write, a turn end or a wait", () => {
    expect(deriveActivity({ ...base, transcriptAt: T0 - QUIET_MS, now: T0 }).state).toBe("working");
    expect(deriveActivity({ ...base, transcriptAt: T0 - QUIET_MS - 1, now: T0 })).toEqual({ state: "quiet", since: T0 - QUIET_MS - 1 });
    // With no transcript known, the start or the last prompt is the last sign of life.
    expect(deriveActivity({ ...base, now: T0 }).state).toBe("quiet");
    expect(deriveActivity({ ...base, record: rec("prompt", T0 - MIN), now: T0 }).state).toBe("working");
  });

  it("waits for permission only while the screen shows the menu, with the notification's time and text", () => {
    const prompt = rec("notification", T0 - 12 * MIN, { notificationType: "permission_prompt", message: "Claude needs your permission to use Bash" });
    // The hook's own transcript lines land just after it: within the tolerance it still counts.
    const waiting = deriveActivity({ ...base, tmux: "needs-attention", record: prompt, transcriptAt: T0 - 12 * MIN + RECORD_TOLERANCE_MS, now: T0 });
    expect(waiting).toEqual({ state: "waiting-permission", since: T0 - 12 * MIN, detail: "Claude needs your permission to use Bash" });
    expect(activityText({ state: waiting.state, since: new Date(waiting.since).toISOString() }, T0)).toBe("waiting for permission 12 min");
    expect(deriveActivity({ ...base, tmux: "needs-attention", transcriptAt: T0 - 3 * MIN, now: T0 })).toEqual({ state: "waiting-permission", since: T0 - 3 * MIN });
  });

  it("takes an answered permission prompt followed by a long command for work, not a wait", () => {
    // Answered 6 minutes ago; the allowed command still runs and writes nothing.
    const prompt = rec("notification", T0 - 6 * MIN, { notificationType: "permission_prompt" });
    expect(deriveActivity({ ...base, record: prompt, transcriptAt: T0 - 6 * MIN, now: T0 })).toEqual({ state: "working", since: T0 - 6 * MIN });
    expect(deriveActivity({ ...base, record: prompt, transcriptAt: T0 - 6 * MIN, now: T0 + 5 * MIN }).state).toBe("quiet");
  });

  it("stays working while the screen keeps changing, though the transcript is still", () => {
    const still = { ...base, transcriptAt: T0 - 30 * MIN, now: T0 };
    expect(deriveActivity({ ...still, screenChangedAt: T0 - MIN })).toEqual({ state: "working", since: T0 - 30 * MIN });
    expect(deriveActivity({ ...still, screenChangedAt: T0 - QUIET_MS - 1 })).toEqual({ state: "quiet", since: T0 - QUIET_MS - 1 });
    // A screen change never hides a turn end.
    expect(deriveActivity({ ...still, record: rec("stop", T0 - 30 * MIN), screenChangedAt: T0 }).state).toBe("idle");
  });

  it("waits for input on a question dialog or AskUserQuestion", () => {
    for (const type of ["elicitation_dialog", "elicitation_url_dialog", "agent_needs_input"]) {
      expect(deriveActivity({ ...base, record: rec("notification", T0 - MIN, { notificationType: type }), transcriptAt: T0 - MIN, now: T0 }).state).toBe("waiting-input");
    }
    expect(deriveActivity({ ...base, record: rec("ask", T0 - MIN, { message: "Which cache?" }), transcriptAt: T0 - MIN, now: T0 })).toEqual({
      state: "waiting-input",
      since: T0 - MIN,
      detail: "Which cache?",
    });
  });

  it("waits on the manager from the time it asked, even after its turn ended", () => {
    const asked = rec("worker-ask", T0 - 2 * MIN, { askedAt: new Date(T0 - 30 * MIN).toISOString(), message: "Which cache?" });
    expect(deriveActivity({ ...base, record: asked, transcriptAt: T0 - 2 * MIN, now: T0 })).toEqual({ state: "waiting-manager", since: T0 - 30 * MIN, detail: "Which cache?", turnEndedAt: T0 - 2 * MIN });
  });

  it("is idle after a turn ended, until the transcript moves again", () => {
    expect(deriveActivity({ ...base, record: rec("stop", T0 - 40 * MIN), transcriptAt: T0 - 40 * MIN, now: T0 })).toEqual({ state: "idle", since: T0 - 40 * MIN });
    expect(deriveActivity({ ...base, record: rec("stop", T0 - 40 * MIN), transcriptAt: T0 - MIN, now: T0 }).state).toBe("working");
  });

  it("passes tmux's own states through", () => {
    for (const tmux of ["needs-trust", "exited", "gone"] as const) expect(deriveActivity({ ...base, tmux, now: T0 }).state).toBe(tmux);
  });

  it("says how long in words", () => {
    expect(duration(59 * MIN)).toBe("59 min");
    expect(duration(120 * MIN)).toBe("2 h");
    expect(duration(130 * MIN)).toBe("2 h 10 min");
    expect(activityText({ state: "quiet", since: new Date(T0 - 25 * MIN).toISOString() }, T0)).toBe("quiet for 25 min");
    expect(activityText({ state: "waiting-manager", since: new Date(T0 - 5 * MIN).toISOString(), detail: "Which cache?" }, T0)).toBe("waiting on manager 5 min: Which cache?");
  });
});

describe("liveness and menus", () => {
  it("counts a write to a subagent's transcript as the session's", async () => {
    const dir = await tempDir();
    const main = join(dir, "abc.jsonl");
    await writeFile(main, entry("assistant", T0 - 30 * MIN));
    await utimes(main, (T0 - 30 * MIN) / 1000, (T0 - 30 * MIN) / 1000);
    expect(await transcriptWrittenAt(main)).toBe(T0 - 30 * MIN);
    await mkdir(join(dir, "abc", "subagents"), { recursive: true });
    const sub = join(dir, "abc", "subagents", "agent-1.jsonl");
    await writeFile(sub, entry("assistant", T0 - MIN));
    await utimes(sub, (T0 - MIN) / 1000, (T0 - MIN) / 1000);
    expect(await transcriptWrittenAt(main)).toBe(T0 - MIN);
  });

  it("sees the screen change when output is printed, not when the status line ticks", async () => {
    const dir = await tempDir();
    const screen = (body: string, ticker: string) => `${body}\n✻ Running… (${ticker} · esc to interrupt)\n> \n`;
    expect(await screenChangedAt(dir, "s", screen("building", "1m 2s"), T0)).toBeUndefined();
    expect(screenDigest(screen("building", "1m 2s"))).toBe(screenDigest(screen("building", "9m 40s")));
    // Only the ticker moved: no change seen yet.
    expect(await screenChangedAt(dir, "s", screen("building", "5m 3s"), T0 + 5 * MIN)).toBeUndefined();
    expect(await screenChangedAt(dir, "s", screen("building\nPASS test/a.test.ts", "8m"), T0 + 8 * MIN)).toBe(T0 + 8 * MIN);
    expect(await screenChangedAt(dir, "s", screen("building\nPASS test/a.test.ts", "9m"), T0 + 9 * MIN)).toBe(T0 + 8 * MIN);
  });

  it("finds a menu's options by its cursor, never a numbered list in the session's own text", () => {
    const text = "Plan:\n1. read the brief\n2. write the parser\n3. run the tests\n";
    expect(menuOptions(text)).toEqual([]);
    const menu = `${text}\nBash command\n  rm -rf build\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don't ask again for rm\n     commands in this folder\n  3. No, and tell Claude what to do differently (esc)\n`;
    expect(menuOptions(menu)).toEqual([1, 2, 3]);
  });
});

const HOUR = 60 * MIN;

/** Sets a file's access and modification time, in epoch milliseconds. */
async function touch(file: string, at: number): Promise<void> {
  await utimes(file, at / 1000, at / 1000);
}

/** A synthetic transcript in a fresh folder, its modification time set to `mtime`. */
async function transcript(text: string, mtime: number): Promise<string> {
  const file = join(await tempDir(), "s.jsonl");
  await writeFile(file, text);
  await touch(file, mtime);
  return file;
}

/** An `open` that wraps the real file handle and counts each read. */
function counting() {
  const reads: Array<{ position: number; bytes: number }> = [];
  const fs: TranscriptFileSystem = {
    open: async (path, flags) => {
      const handle = await open(path, flags);
      return {
        stat: () => handle.stat(),
        read: async (buffer, offset, length, position) => {
          const result = await handle.read(buffer, offset, length, position);
          reads.push({ position, bytes: result.bytesRead });
          return result;
        },
        close: () => handle.close(),
      };
    },
  };
  return { fs, reads, bytes: () => reads.reduce((sum, r) => sum + r.bytes, 0) };
}

/** What an idle turn's end and a later compaction write: one synthetic line of each shape Claude Code writes, none of it work. */
function idleCompaction(turnEnd: number, compactedAt: number): string {
  const attachment = (type: string, extra: object = {}) => entry("attachment", compactedAt, { attachment: { type, ...extra } });
  const lines = [
    entry("attachment", turnEnd, { attachment: { type: "hook_success", hookEvent: "Stop" } }),
    entry("system", turnEnd, { subtype: "stop_hook_summary" }),
    entry("system", turnEnd, { subtype: "turn_duration" }),
    entry("pr-link", turnEnd),
    entry("system", compactedAt, { subtype: "compact_boundary" }),
    entry("user", compactedAt, { isCompactSummary: true, message: { role: "user", content: "Summary of the earlier turns." } }),
    entry("system", compactedAt, { subtype: "informational" }),
    entry("system", compactedAt, { subtype: "away_summary" }),
    entry("pr-link", compactedAt),
    entry("queue-operation", compactedAt),
    entry("api-request", compactedAt),
    entry("api-request-shape", compactedAt),
    ...[
      "compact_file_reference",
      "invoked_skills",
      "deferred_tools_delta",
      "deferred_tools_record",
      "agent_listing_delta",
      "mcp_instructions_delta",
      "auto_mode_rules",
      "sandbox_instructions",
      "environment",
      "model",
      "file",
      "date",
      "instructions",
      "session_context",
      "credential_org",
      "prompt_snapshot",
      "remote_session_change",
      "task_status",
    ].map((type) => attachment(type)),
    // Padded past one 64 KiB read, so the scan must go back over several.
    attachment("skill_listing", { content: "x".repeat(150_000) }),
    attachment("hook_success", { hookEvent: "SessionStart" }),
    attachment("hook_additional_context", { hookEvent: "SessionStart" }),
    attachment("hook_additional_context", { hookEvent: "UserPromptSubmit" }),
    attachment("async_hook_response", { hookEvent: "PostToolUse" }),
    entry("user", compactedAt, { message: { role: "user", content: "<command-name>/compact</command-name>" } }),
    entry("user", compactedAt, { isMeta: true, message: { role: "user", content: "<local-command-caveat>Caveat text.</local-command-caveat>" } }),
    entry("user", compactedAt, { message: { role: "user", content: "<local-command-stdout>Compacted.</local-command-stdout>" } }),
    entry("user", compactedAt, { isMeta: true, message: { role: "user", content: "Meta text." } }),
    entry("user", compactedAt, { message: { role: "user", content: "<bash-input>ls</bash-input>" } }),
    entry("user", compactedAt, { message: { role: "user", content: "<bash-stdout>a.txt</bash-stdout>" } }),
    `${JSON.stringify({ type: "last-prompt" })}\n`,
  ];
  return lines.join("");
}

describe("the transcript's last activity entry", () => {
  const base = { tmux: "running" as const, startedAt: T0 - HOUR };
  const stopped = rec("stop", T0);

  it("is idle, not quiet, when the transcript was only touched", async () => {
    const file = await transcript(entry("assistant", T0), T0 + 3 * HOUR);
    const at = await transcriptWrittenAt(file);
    expect(at).toBe(T0);
    expect(deriveActivity({ ...base, record: stopped, ...(at !== undefined ? { transcriptAt: at } : {}), now: T0 + 3 * HOUR + 11 * MIN })).toEqual({
      state: "idle",
      since: T0,
    });
  });

  it("is working on new work after a stop, and quiet once it goes still", async () => {
    const file = await transcript(entry("assistant", T0), T0);
    await appendFile(file, entry("assistant", T0 + MIN));
    await touch(file, T0 + MIN);
    const at = await transcriptWrittenAt(file);
    expect(at).toBe(T0 + MIN);
    const derive = (now: number) => deriveActivity({ ...base, record: stopped, ...(at !== undefined ? { transcriptAt: at } : {}), now });
    expect(derive(T0 + 2 * MIN).state).toBe("working");
    expect(derive(T0 + MIN + QUIET_MS + 1).state).toBe("quiet");
  });

  it("is idle after a compaction while idle, though the compaction wrote over 64 KiB", async () => {
    const text = entry("assistant", T0) + idleCompaction(T0 + 1000, T0 + 3 * HOUR);
    expect(text.length).toBeGreaterThan(64 * 1024);
    const file = await transcript(text, T0 + 3 * HOUR);
    const at = await transcriptWrittenAt(file);
    expect(at).toBe(T0);
    expect(deriveActivity({ ...base, record: stopped, ...(at !== undefined ? { transcriptAt: at } : {}), now: T0 + 3 * HOUR + 11 * MIN })).toEqual({
      state: "idle",
      since: T0,
    });
  });

  it("counts a tool result and a typed message after it", async () => {
    const fixture = entry("assistant", T0) + idleCompaction(T0 + 1000, T0 + 3 * HOUR);
    const result = entry("user", T0 + MIN, { message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } });
    const typed = entry("user", T0 + MIN, { message: { role: "user", content: "go on" } });
    for (const line of [result, typed]) expect(await transcriptWrittenAt(await transcript(fixture + line, T0 + 3 * HOUR))).toBe(T0 + MIN);
  });

  it("stays working through a long tool run that reports progress, but not through a hook's progress", async () => {
    let text = entry("assistant", T0, { message: { role: "assistant", content: [{ type: "tool_use", name: "Bash" }] } });
    for (let m = 1; m <= 15; m++) text += entry("progress", T0 + m * MIN, { data: { type: "bash_progress" } });
    const file = await transcript(text, T0 + 15 * MIN);
    const at = await transcriptWrittenAt(file);
    expect(at).toBe(T0 + 15 * MIN);
    expect(deriveActivity({ ...base, record: rec("prompt", T0), ...(at !== undefined ? { transcriptAt: at } : {}), now: T0 + 16 * MIN }).state).toBe("working");

    const hooks =
      entry("assistant", T0) +
      entry("progress", T0 + MIN, { data: { type: "hook_progress", hookEvent: "Notification" } }) +
      entry("progress", T0 + 3 * HOUR, { data: { type: "hook_progress", hookEvent: "PreCompact" } }) +
      entry("progress", T0 + 3 * HOUR, { data: { type: "hook_progress", hookEvent: "SessionStart" } }) +
      // A progress kind Klyro does not know, or one with no kind, is not work either.
      entry("progress", T0 + 3 * HOUR, { data: { type: "keep_alive_progress" } }) +
      entry("progress", T0 + 3 * HOUR, {});
    expect(await transcriptWrittenAt(await transcript(hooks, T0 + 3 * HOUR))).toBe(T0);
    for (const type of ["agent_progress", "mcp_progress"]) {
      expect(await transcriptWrittenAt(await transcript(entry("assistant", T0) + entry("progress", T0 + MIN, { data: { type } }), T0 + MIN))).toBe(T0 + MIN);
    }
  });

  it("reads one 64 KiB chunk from the end when the last line is an entry", async () => {
    const file = await transcript(`${"x".repeat(5_000_000)}\n${entry("assistant", T0)}`, T0 + MIN);
    const { size } = await stat(file);
    const count = counting();
    expect(await lastEntryAt(file, count.fs)).toBe(T0);
    expect(count.bytes()).toBeLessThanOrEqual(65_536);
    for (const read of count.reads) expect(read.position).toBeGreaterThanOrEqual(size - 65_536);
  });

  it("stops at TRANSCRIPT_SCAN_BYTES and falls back to the modification time", async () => {
    let filler = "";
    while (filler.length < 3_000_000) filler += entry("system", T0 + MIN, { subtype: "informational", pad: "y".repeat(1000) });
    const file = await transcript(entry("assistant", T0) + filler, T0 + 2 * HOUR);
    const count = counting();
    expect(await lastEntryAt(file, count.fs)).toBe(T0 + 2 * HOUR);
    expect(count.bytes()).toBeLessThanOrEqual(TRANSCRIPT_SCAN_BYTES);
  });

  it("keeps a scan while the file's size stays the same", async () => {
    const file = await transcript(entry("assistant", T0), T0 + MIN);
    expect(await lastEntryAt(file)).toBe(T0);
    await touch(file, T0 + HOUR);
    const count = counting();
    expect(await lastEntryAt(file, count.fs)).toBe(T0);
    expect(count.bytes()).toBe(0);

    const none = await transcript(entry("system", T0), T0 + MIN);
    expect(await lastEntryAt(none)).toBe(T0 + MIN);
    await touch(none, T0 + HOUR);
    const again = counting();
    expect(await lastEntryAt(none, again.fs)).toBe(T0 + HOUR);
    expect(again.bytes()).toBe(0);
  });

  it("reads background shells again only once the file changed, and still ages them out", async () => {
    const shell = (id: string, at: number) => entry("user", at, { toolUseResult: { backgroundTaskId: id } });
    const file = await transcript(shell("b1", T0) + shell("b2", T0 + HOUR), T0 + HOUR);
    expect(await runningBackgroundShells(file, T0)).toBe(2);
    const count = counting();
    expect(await runningBackgroundShells(file, T0 + 1, count.fs)).toBe(1);
    expect(await runningBackgroundShells(file, T0 + 2 * HOUR, count.fs)).toBe(0);
    expect(count.bytes()).toBe(0);
    await appendFile(file, shell("b3", T0 + 2 * HOUR));
    expect(await runningBackgroundShells(file, T0 + 2 * HOUR, count.fs)).toBe(1);
    expect(count.bytes()).toBeGreaterThan(0);
  });

  it("falls back to the modification time when no entry can be parsed", async () => {
    expect(await transcriptWrittenAt(await transcript("{not json\n", T0 + MIN))).toBe(T0 + MIN);
    const huge = `{"type":"assistant","timestamp":"${new Date(T0).toISOString()}","pad":"${"z".repeat(TRANSCRIPT_SCAN_BYTES + 10)}"}\n`;
    expect(await transcriptWrittenAt(await transcript(huge, T0 + MIN))).toBe(T0 + MIN);
  });

  it("is undefined for a missing file, and never reads a FIFO", { timeout: 1000 }, async () => {
    const dir = await tempDir();
    expect(await transcriptWrittenAt(join(dir, "missing.jsonl"))).toBeUndefined();
    if (process.platform === "win32") return;
    const fifo = join(dir, "fifo.jsonl");
    execFileSync("mkfifo", [fifo]);
    const count = counting();
    expect(await lastEntryAt(fifo, count.fs)).toBeUndefined();
    expect(count.reads).toHaveLength(0);
    expect(await transcriptWrittenAt(fifo)).toBeUndefined();
  });

  it("never gives a time later than the file's modification time", async () => {
    expect(await transcriptWrittenAt(await transcript(entry("assistant", T0 + 2 * HOUR), T0 + HOUR))).toBe(T0 + HOUR);
  });
});

describe("a compaction's start", () => {
  const base = { tmux: "running" as const, startedAt: T0 - HOUR };

  it("keeps the Stop recorded before it, with the new transcript path", async () => {
    const dir = await tempDir();
    await recordActivity(dir, "s", { event: "stop", transcriptPath: "/old.jsonl" }, T0);
    await recordActivity(dir, "s", { event: "start", source: "compact", transcriptPath: "/new.jsonl" }, T0 + 3 * HOUR);
    const record = await readActivity(dir, "s");
    expect(record).toEqual({ event: "stop", at: new Date(T0).toISOString(), transcriptPath: "/new.jsonl" });
    if (record === undefined) throw new Error("no record");
    expect(deriveActivity({ ...base, record, transcriptAt: T0, now: T0 + 3 * HOUR + 11 * MIN })).toEqual({ state: "idle", since: T0 });
  });

  it("keeps a worker's open question and an API error", async () => {
    const dir = await tempDir();
    await recordActivity(dir, "s", { event: "worker-ask", message: "Which cache?" }, T0);
    await recordActivity(dir, "s", { event: "stop" }, T0 + MIN);
    const asked = await readActivity(dir, "s");
    await recordActivity(dir, "s", { event: "start", source: "compact" }, T0 + HOUR);
    expect(await readActivity(dir, "s")).toEqual(asked);
    expect(asked).toMatchObject({ askedAt: new Date(T0).toISOString(), question: "Which cache?" });

    const failed = await tempDir();
    await recordActivity(failed, "s", { event: "stop-failure", failure: { error: "server_error", retries: 0, runAt: T0 } }, T0);
    const failure = await readActivity(failed, "s");
    await recordActivity(failed, "s", { event: "start", source: "compact" }, T0 + HOUR);
    expect(await readActivity(failed, "s")).toEqual(failure);
  });

  it("with nothing recorded before it, is no sign of life", async () => {
    const dir = await tempDir();
    const S = T0;
    await recordActivity(dir, "s", { event: "start", source: "compact" }, S + 20 * MIN);
    const record = await readActivity(dir, "s");
    expect(record).toEqual({ event: "start", at: new Date(S + 20 * MIN).toISOString(), source: "compact" });
    if (record === undefined) throw new Error("no record");
    expect(deriveActivity({ tmux: "running", record, transcriptAt: S + MIN, startedAt: S, now: S + 21 * MIN })).toEqual({ state: "quiet", since: S + MIN });
  });

  it("leaves other starts as they were, with their source recorded", async () => {
    for (const source of ["startup", "resume", "clear"]) {
      const dir = await tempDir();
      await recordActivity(dir, "s", { event: "stop" }, T0);
      await recordActivity(dir, "s", { event: "start", source }, T0 + HOUR);
      const record = await readActivity(dir, "s");
      expect(record).toEqual({ event: "start", at: new Date(T0 + HOUR).toISOString(), source });
      if (record === undefined) throw new Error("no record");
      expect(deriveActivity({ ...base, record, transcriptAt: T0, now: T0 + HOUR + QUIET_MS })).toEqual({ state: "working", since: T0 + HOUR });
      expect(deriveActivity({ ...base, record, transcriptAt: T0, now: T0 + HOUR + QUIET_MS + 1 }).state).toBe("quiet");
    }
  });

  it("reads a start recorded before Klyro kept the source as it did then", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "sessions", "s"), { recursive: true });
    await writeFile(activityFile(dir, "s"), JSON.stringify({ event: "start", at: new Date(T0 + HOUR).toISOString() }));
    const record = await readActivity(dir, "s");
    expect(record).toEqual({ event: "start", at: new Date(T0 + HOUR).toISOString() });
    if (record === undefined) throw new Error("no record");
    expect(deriveActivity({ ...base, record, transcriptAt: T0, now: T0 + HOUR + MIN })).toEqual({ state: "working", since: T0 + HOUR });
  });
});

describe("recordActivity", () => {
  it("keeps the transcript path, keeps a worker's question through its Stop, and an idle prompt never hides a wait", async () => {
    const dir = await tempDir();
    await recordActivity(dir, "s", { event: "start", transcriptPath: "/t.jsonl" }, T0);
    await recordActivity(dir, "s", { event: "worker-ask", message: "Which cache?" }, T0 + MIN);
    await recordActivity(dir, "s", { event: "stop" }, T0 + 2 * MIN);
    expect(await readActivity(dir, "s")).toEqual({
      event: "worker-ask",
      at: new Date(T0 + 2 * MIN).toISOString(),
      askedAt: new Date(T0 + MIN).toISOString(),
      question: "Which cache?",
      message: "Which cache?",
      transcriptPath: "/t.jsonl",
    });
    await recordActivity(dir, "s", { event: "notification", notificationType: "idle_prompt" }, T0 + 3 * MIN);
    expect((await readActivity(dir, "s"))?.event).toBe("worker-ask");
    // The manager's answer arrives as a typed message: the wait is over.
    await recordActivity(dir, "s", { event: "prompt" }, T0 + 4 * MIN);
    expect(await readActivity(dir, "s")).toEqual({ event: "prompt", at: new Date(T0 + 4 * MIN).toISOString(), transcriptPath: "/t.jsonl" });
  });

  it("carries an open question through a permission prompt, so the Stop after it still waits on the manager", async () => {
    const dir = await tempDir();
    await recordActivity(dir, "s", { event: "worker-ask", message: "Which cache?" }, T0);
    await recordActivity(dir, "s", { event: "notification", notificationType: "permission_prompt", message: "Claude needs your permission to use Bash" }, T0 + MIN);
    expect(await readActivity(dir, "s")).toMatchObject({ event: "notification", askedAt: new Date(T0).toISOString(), question: "Which cache?" });
    await recordActivity(dir, "s", { event: "stop" }, T0 + 2 * MIN);
    const record = await readActivity(dir, "s");
    expect(record).toMatchObject({ event: "worker-ask", askedAt: new Date(T0).toISOString(), message: "Which cache?" });
    if (record === undefined) throw new Error("no record");
    expect(deriveActivity({ tmux: "running", record, transcriptAt: T0 + 2 * MIN, startedAt: T0 - MIN, now: T0 + 3 * MIN })).toEqual({
      state: "waiting-manager",
      since: T0,
      turnEndedAt: Date.parse(record.at),
      detail: "Which cache?",
    });
  });

  it("keeps a Stop through a notification that asks for nothing, so the turn end never reads as quiet (#58)", async () => {
    const dir = await tempDir();
    await recordActivity(dir, "s", { event: "stop", transcriptPath: "/t.jsonl" }, T0);
    for (const notificationType of ["idle_prompt", "auth_success", "other", undefined]) {
      await recordActivity(dir, "s", { event: "notification", ...(notificationType !== undefined ? { notificationType } : {}) }, T0 + 20 * MIN);
      expect(await readActivity(dir, "s")).toEqual({ event: "stop", at: new Date(T0).toISOString(), transcriptPath: "/t.jsonl" });
    }
    const record = await readActivity(dir, "s");
    if (record === undefined) throw new Error("no record");
    // Half an hour after the turn ended, the session is idle since the Stop, never working or quiet.
    expect(deriveActivity({ tmux: "running", record, transcriptAt: T0, screenChangedAt: T0 + 20 * MIN, startedAt: T0 - HOUR, now: T0 + 35 * MIN })).toEqual({ state: "idle", since: T0 });
    // A notification that asks for something still replaces it.
    await recordActivity(dir, "s", { event: "notification", notificationType: "elicitation_dialog", message: "Pick one" }, T0 + 40 * MIN);
    expect(await readActivity(dir, "s")).toMatchObject({ event: "notification", notificationType: "elicitation_dialog" });
  });

  it("never uses a name that is not a session's as a path", () => {
    expect(() => activityFile("/s", "../../etc")).toThrow(/not a Klyro session name/);
  });
});

async function cli(env: Record<string, string>, runner = fakeRunner(() => undefined).run) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC" }));
  const clock = new FakeClock(T0);
  let out = "";
  const run = async (args: string[], stdin = "") => {
    out = "";
    const program = buildProgram({
      env,
      paths,
      clock,
      run: runner,
      out: (t) => {
        out += t;
      },
      fail: () => {},
      interactive: async () => 0,
      stdin: async () => stdin,
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", ...args]);
    return out;
  };
  return { run, paths, clock };
}

describe("activity hooks", () => {
  const worker = { KLYRO_SESSION: "klyro-worker-a", KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2" };

  it("records notifications, turn ends and session ends, and prints nothing", async () => {
    const k = await cli(worker);
    const input = (extra: object) => JSON.stringify({ session_id: "u", transcript_path: "/p/u.jsonl", ...extra });
    expect(await k.run(["hook", "notification"], input({ notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" }))).toBe("");
    expect(await readActivity(k.paths.stateDir, "klyro-worker-a")).toEqual({
      event: "notification",
      at: new Date(T0).toISOString(),
      transcriptPath: "/p/u.jsonl",
      message: "Claude needs your permission to use Bash",
      notificationType: "permission",
    });
    expect(await k.run(["hook", "stop"], input({ stop_hook_active: false }))).toBe("");
    expect((await readActivity(k.paths.stateDir, "klyro-worker-a"))?.event).toBe("stop");
    expect(await k.run(["hook", "session-end"], input({ reason: "prompt_input_exit" }))).toBe("");
    expect(await readActivity(k.paths.stateDir, "klyro-worker-a")).toMatchObject({ event: "session-end", message: "prompt_input_exit" });
    await k.run(["hook", "prompt"], input({ prompt: "go on" }));
    expect((await readActivity(k.paths.stateDir, "klyro-worker-a"))?.event).toBe("prompt");
    // Unreadable input still records, and never fails the session.
    expect(await k.run(["hook", "stop"], "not json")).toBe("");
    expect(await readActivity(k.paths.stateDir, "klyro-worker-a")).toMatchObject({ event: "stop", transcriptPath: "/p/u.jsonl" });
  });

  it("keeps the Stop through a compaction's session-start, and records only a text source", async () => {
    const k = await cli(worker);
    await k.run(["hook", "stop"], JSON.stringify({ transcript_path: "/p/u.jsonl" }));
    await k.run(["hook", "session-start"], JSON.stringify({ source: "compact", transcript_path: "/t.jsonl" }));
    expect(await readActivity(k.paths.stateDir, "klyro-worker-a")).toEqual({ event: "stop", at: new Date(T0).toISOString(), transcriptPath: "/t.jsonl" });
    await k.run(["hook", "session-start"], JSON.stringify({ source: 42 }));
    expect(await readActivity(k.paths.stateDir, "klyro-worker-a")).toEqual({ event: "start", at: new Date(T0).toISOString(), transcriptPath: "/t.jsonl" });
    // Only a source Claude Code sends is kept, so no long or unknown text reaches activity.json.
    await k.run(["hook", "session-start"], JSON.stringify({ source: "x".repeat(10_000) }));
    expect(await readActivity(k.paths.stateDir, "klyro-worker-a")).toEqual({ event: "start", at: new Date(T0).toISOString(), transcriptPath: "/t.jsonl" });
    await k.run(["hook", "session-start"], JSON.stringify({ source: "resume" }));
    expect(await readActivity(k.paths.stateDir, "klyro-worker-a")).toMatchObject({ event: "start", source: "resume" });
  });

  it("records nothing outside a Klyro session, and only for the activity hooks", async () => {
    const dir = await tempDir();
    await runActivityHook("stop", {}, "{}", dir, new FakeClock(T0));
    await runActivityHook("guard-bash", { KLYRO_SESSION: "s" }, "{}", dir, new FakeClock(T0));
    expect(await readActivity(dir, "s")).toBeUndefined();
    expect([...ACTIVITY_HOOKS].sort()).toEqual(["notification", "session-end", "stop"]);
  });

  it("refuses a worker's AskUserQuestion always, pointing it at `klyro worker ask`", async () => {
    const k = await cli(worker);
    const denied = JSON.parse(await k.run(["hook", "ask"], JSON.stringify({ tool_input: { questions: [{ question: "Which cache?" }] } })));
    expect(denied.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    expect(denied.hookSpecificOutput.permissionDecisionReason).toContain("klyro worker ask");
  });

  it("refuses every other session's AskUserQuestion while the owner is here, pointing it at the inbox", async () => {
    for (const role of ["manager", "triage"]) {
      const k = await cli({ KLYRO_SESSION: `klyro-${role}-a`, KLYRO_ROLE: role, KLYRO_REF: "o/r#1" });
      const denied = JSON.parse(await k.run(["hook", "ask"], JSON.stringify({ tool_input: { questions: [{ question: "Which cache?" }] } })));
      expect(denied.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
      expect(denied.hookSpecificOutput.permissionDecisionReason).toContain("klyro decision post");
      // Refused, so nothing waits on the screen.
      expect(await readActivity(k.paths.stateDir, `klyro-${role}-a`)).toBeUndefined();
    }
  });

  it("sends a manager's turn that ends on a question back once, to the inbox", async () => {
    const env = { KLYRO_SESSION: "klyro-manager-a", KLYRO_ROLE: "manager", KLYRO_REF: "o/r#1" };
    const question = { last_assistant_message: "PR 7 merged.\n\nMay I close #59 as already fixed?" };
    const k = await cli(env);
    const answer = JSON.parse(await k.run(["hook", "stop"], JSON.stringify(question)));
    expect(answer).toEqual({ decision: "block", reason: expect.stringContaining("klyro decision post") });
    // Counted for the scorecard's cost report.
    expect(JSON.parse(await readFile(join(k.paths.stateDir, "chat-questions.jsonl"), "utf8"))).toEqual({ at: T0, session: "klyro-manager-a" });
    // The turn goes on, so no turn end is recorded.
    expect(await readActivity(k.paths.stateDir, "klyro-manager-a")).toBeUndefined();
    // The next end of the same turn always ends it, even on a question.
    expect(await k.run(["hook", "stop"], JSON.stringify({ ...question, stop_hook_active: true }))).toBe("");
    expect(await readActivity(k.paths.stateDir, "klyro-manager-a")).toMatchObject({ event: "stop" });
    // The path bin.ts takes prints the same answer.
    const printed: string[] = [];
    const deps = { env, stdin: async () => JSON.stringify(question), paths: k.paths, clock: new FakeClock(T0), print: (output: string) => void printed.push(output) };
    expect(await runFastHook("stop", deps)).toBe(true);
    expect(printed.map((p) => JSON.parse(p))).toEqual([answer]);
  });

  it("lets a turn end that asks nothing, or that is not a manager's", async () => {
    const manager = await cli({ KLYRO_SESSION: "klyro-manager-a", KLYRO_ROLE: "manager", KLYRO_REF: "o/r#1" });
    for (const input of ["not json", "{}", JSON.stringify({ last_assistant_message: "PR 7 merged." })]) expect(await manager.run(["hook", "stop"], input)).toBe("");
    const other = await cli(worker);
    expect(await other.run(["hook", "stop"], JSON.stringify({ last_assistant_message: "Which cache?" }))).toBe("");
    expect(await readActivity(other.paths.stateDir, "klyro-worker-a")).toMatchObject({ event: "stop" });
  });

  it("tells a question from a question mark in code, a quote or a link", () => {
    for (const asks of ["May I?", "**May I close it?**", "Two things:\n- May I close #59?\n- Then I go on.", "Should I call it \"done\"?", "```\nx\n```\nShall I?", "Наистина ли?", "Close `#59`?", "May I close https://github.com/o/r/issues/59?", "Done (may I close it?).", "May I close it?!", "May I close #59, or should it go to the inbox?", "Should I change `src/decisions/store.ts`?", "May I edit web/src/views/inbox/list.tsx?", "Is https://github.com/o/r/blob/main/src/decisions/store.ts right?"]) expect(asksInChat(asks), asks).toBe(true);
    for (const plain of ["", "Done.", "Run `a ? b : c?` first.", "```ts\nconst a = b ?\n// why?\n```\nDone.", "~~~\nwhy?\n~~~", "```\nleft open?", "> Which cache?\n\nAnswered.", "See https://x.test/a?b=1 too.", "Posted as decision d-12-close: may I close it?", "One question waits in your inbox: may I go on?", "The „Още?\" button works, and \"Why?\" too.", "**In your [decision inbox](http://localhost:6767/inbox): may I go on?**", "Posted at `localhost:6767/decisions`: may I go on?", "See https://mac.tail.ts.net/decisions: may I go on?", "x?.y is safe", "a ?? b"]) expect(asksInChat(plain), plain).toBe(false);
  });
});

describe("klyro worker ask", () => {
  const worker = { KLYRO_SESSION: "klyro-worker-a", KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2" };

  it("appends a worker-question to the track's events and records the worker as waiting on its manager", async () => {
    const k = await cli({ ...worker, KLYRO_TRACK: "o/r#1" });
    const out = await k.run(["worker", "ask", "Which cache? Checked the brief; I recommend disk."]);
    expect(out).toContain("Asked the manager of o/r#1 (event 1)");
    const events = await new EventBus({ dir: join(k.paths.stateDir, "events"), clock: k.clock }).read(parseTicketRef("o/r#1"));
    expect(events.map((e) => [e.type, e.ticket, e.session, e.detail])).toEqual([
      ["worker-question", "o/r#2", "klyro-worker-a", "Which cache? Checked the brief; I recommend disk."],
    ]);
    expect(await readActivity(k.paths.stateDir, "klyro-worker-a")).toMatchObject({ event: "worker-ask", askedAt: new Date(T0).toISOString() });
  });

  it("finds the track from its events when the worker was started by hand", async () => {
    const k = await cli(worker);
    const registry = new TrackRegistry(join(k.paths.configDir, "tracks.json"));
    await registry.add(parseTicketRef("o/r#9"), new Date(T0));
    await registry.add(parseTicketRef("o/r#1"), new Date(T0));
    const bus = new EventBus({ dir: join(k.paths.stateDir, "events"), clock: k.clock });
    await bus.append(parseTicketRef("o/r#1"), [{ type: "claimed", ticket: "o/r#2", detail: "claimed" }]);
    await k.run(["worker", "ask", "Which cache?"]);
    expect((await bus.read(parseTicketRef("o/r#1"))).map((e) => e.type)).toEqual(["claimed", "worker-question"]);
  });

  it("runs only inside a worker session, and the guard lets a worker run it", async () => {
    const k = await cli({ KLYRO_SESSION: "klyro-manager-a", KLYRO_ROLE: "manager", KLYRO_REF: "o/r#1" });
    await expect(k.run(["worker", "ask", "x"])).rejects.toThrow(/only inside a Klyro worker session/);
    expect(guardBash("klyro worker ask 'Which cache?'", "worker")).toBeUndefined();
    expect(guardBash("klyro session choose klyro-worker-b 1", "worker")).toMatch(/manager does/);
    expect(guardBash("klyro session choose klyro-worker-b 1", "manager")).toBeUndefined();
  });
});

describe("klyro session list --json", () => {
  it("gives the activity's time as ISO, as the web API does", async () => {
    const tmux = fakeRunner((program, args) => {
      if (program !== "tmux") return undefined;
      if (args.includes("list-panes")) return { stdout: `w|0||${(T0 - 60 * MIN) / 1000}\n` };
      return { stdout: "" };
    });
    const k = await cli({}, tmux.run);
    await new SessionRegistry(join(k.paths.stateDir, "sessions.json")).put({ name: "w", role: "worker", ref: "o/r#2", cwd: "/w", startedAt: new Date(T0 - 60 * MIN).toISOString() });
    await recordActivity(k.paths.stateDir, "w", { event: "stop" }, T0 - 5 * MIN);
    const [listed] = JSON.parse(await k.run(["session", "list", "--json"])) as Array<{ activity: unknown }>;
    expect(listed?.activity).toEqual({ state: "idle", since: new Date(T0 - 5 * MIN).toISOString() });
  });
});

describe("session service", () => {
  async function setup(screen: string | (() => string) = "", startedAt = T0 - 60 * MIN) {
    const read = typeof screen === "string" ? () => screen : screen;
    const stateDir = await tempDir();
    const clock = new FakeClock(T0);
    const keys: Array<[string, string]> = [];
    const live: TmuxSession[] = [{ name: "w", alive: true, createdAt: "" }];
    const registry = new SessionRegistry(join(stateDir, "sessions.json"));
    await registry.put({ name: "w", role: "worker", ref: "o/r#2", cwd: "/w", startedAt: new Date(startedAt).toISOString() });
    const svc = new SessionService({
      tmux: {
        newSession: async () => {},
        list: async () => live,
        send: async () => {},
        sendKey: async (name, key) => {
          keys.push([name, key]);
        },
        capture: async () => read(),
        kill: async () => true,
        attachCommand: () => [],
      },
      workspaces: { ensureWorktree: async () => ({ repoDir: "/r", path: "/w", branch: "b" }), removeWorktree: async () => {} },
      registry,
      config: parseConfig({}),
      stateDir,
      clock,
    });
    return { svc, stateDir, keys };
  }

  it("lists each session with its activity, from the hook record and the transcript's age", async () => {
    const { svc, stateDir } = await setup();
    const transcript = join(stateDir, "t.jsonl");
    await writeFile(transcript, "{}\n");
    await utimes(transcript, (T0 - 25 * MIN) / 1000, (T0 - 25 * MIN) / 1000);
    await recordActivity(stateDir, "w", { event: "start", transcriptPath: transcript }, T0 - 30 * MIN);
    expect((await svc.list())[0]?.activity).toEqual({ state: "quiet", since: T0 - 25 * MIN });
    await recordActivity(stateDir, "w", { event: "stop" }, T0 - 25 * MIN);
    expect((await svc.list())[0]?.activity).toEqual({ state: "idle", since: T0 - 25 * MIN });
  });

  it("counts an idle session's background shells started in this run that have not ended", async () => {
    const { svc, stateDir } = await setup();
    const transcript = join(stateDir, "t.jsonl");
    const launch = (id: string, at: number) => entry("user", at, { message: { content: [{ type: "tool_result" }] }, toolUseResult: { backgroundTaskId: id } });
    const ended = (id: string, at: number) => entry("user", at, { message: { content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>` } });
    // b0 began before this run of the session started, so it died with the earlier run.
    await writeFile(transcript, launch("b0", T0 - 70 * MIN) + launch("b1", T0 - 20 * MIN) + launch("b2", T0 - 19 * MIN) + ended("b1", T0 - 18 * MIN) + entry("assistant", T0 - 17 * MIN));
    await recordActivity(stateDir, "w", { event: "start", transcriptPath: transcript }, T0 - 30 * MIN);
    await recordActivity(stateDir, "w", { event: "stop" }, T0 - 17 * MIN);
    expect((await svc.list())[0]?.activity).toEqual({ state: "idle", since: T0 - 17 * MIN, background: 1 });
    await appendFile(transcript, ended("b2", T0 - 5 * MIN));
    await recordActivity(stateDir, "w", { event: "stop" }, T0 - 5 * MIN);
    expect((await svc.list())[0]?.activity).toEqual({ state: "idle", since: T0 - 5 * MIN });
  });

  it("counts a background shell for twelve hours, since a klyro prove can wait for hours in a long line", async () => {
    const { svc, stateDir } = await setup("", T0 - 20 * HOUR);
    const transcript = join(stateDir, "t.jsonl");
    const launch = (id: string, at: number) => entry("user", at, { message: { content: [{ type: "tool_result" }] }, toolUseResult: { backgroundTaskId: id } });
    await writeFile(transcript, launch("old", T0 - 13 * HOUR) + launch("proof", T0 - 11 * HOUR) + entry("assistant", T0 - 3 * HOUR));
    await recordActivity(stateDir, "w", { event: "start", transcriptPath: transcript }, T0 - 14 * HOUR);
    await recordActivity(stateDir, "w", { event: "stop" }, T0 - 3 * HOUR);
    expect((await svc.list())[0]?.activity).toMatchObject({ state: "idle", background: 1 });
  });

  it("picks a menu option only while the screen shows a menu that lists it", async () => {
    const menu = "Bash command\n  rm -rf build\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don't ask again\n  3. No, and tell Claude what to do differently\n";
    const { svc, keys } = await setup(menu);
    await expect(svc.choose("w", 4)).rejects.toThrow(/has no option 4/);
    await svc.choose("w", 3);
    expect(keys).toEqual([["w", "3"]]);
    await expect((await setup("all good\n")).svc.choose("w", 1)).rejects.toThrow(/shows no menu/);
    await expect((await setup("Do you trust the files in this folder?\n❯ 1. Yes, I trust this folder\n")).svc.choose("w", 1)).rejects.toThrow(/only the owner/);
    await expect(svc.choose("w", 0)).rejects.toThrow(/from 1 to 9/);
    // A numbered list in the session's own text above a menu is not the menu.
    const listed = await setup(`Steps:\n4. deploy\n${menu}`);
    await expect(listed.svc.choose("w", 4)).rejects.toThrow(/has no option 4/);
  });

  it("decides on the screen read right before the key, not the one it found the session by", async () => {
    const menu = "Do you want to proceed?\n❯ 1. Yes\n  2. No\n";
    let reads = 0;
    // The menu was answered between finding the session and choosing.
    const { svc, keys } = await setup(() => (reads++ === 0 ? menu : "Running the command…\n"));
    await expect(svc.choose("w", 1)).rejects.toThrow(/shows no menu/);
    expect(reads).toBe(2);
    expect(keys).toEqual([]);
  });

  it("keeps a worker's track on its record and in its environment", async () => {
    const stateDir = await tempDir();
    const started: Array<Record<string, string>> = [];
    const svc = new SessionService({
      tmux: {
        newSession: async (o) => {
          started.push({ ...o.env });
        },
        list: async () => [],
        send: async () => {},
        capture: async () => "",
        kill: async () => true,
        attachCommand: () => [],
      },
      workspaces: { ensureWorktree: async () => ({ repoDir: "/r", path: "/w", branch: "b" }), removeWorktree: async () => {} },
      registry: new SessionRegistry(join(stateDir, "sessions.json")),
      config: parseConfig({}),
      stateDir,
      clock: new FakeClock(T0),
    });
    const view = await svc.startWorker(parseTicketRef("o/r#2"), { track: parseTicketRef("o/r#1") });
    expect(view.record.track).toBe("o/r#1");
    expect(started[0]?.KLYRO_TRACK).toBe("o/r#1");
    expect(JSON.parse(await readFile(join(stateDir, "sessions.json"), "utf8")).sessions[0].track).toBe("o/r#1");
  });
});
