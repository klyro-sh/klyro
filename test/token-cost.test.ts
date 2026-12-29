import { chmod, mkdir, readdir, realpath, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { askRunsFile } from "../src/ask-runs.js";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { trackRegistry } from "../src/context.js";
import { runProcess } from "../src/exec.js";
import { parseTicketRef } from "../src/refs.js";
import { type KlyroEvent, trackKey } from "../src/events/bus.js";
import { helperRunsFile } from "../src/helper-runs.js";
import { writeScorecard } from "../src/scorecard.js";
import { claudeTranscripts } from "../src/runtimes/claude-code/transcripts.js";
import { codexHomeDir } from "../src/paths.js";
import { resolveRuntime, transcriptSources } from "../src/runtimes/index.js";
import type { AgentRuntime } from "../src/runtimes/types.js";
import { SESSION_RUNTIMES_READ_BYTES, sessionRuntimesFile } from "../src/session-runtimes.js";
import { readTokenCost, type TokenCost, tokenCostLines } from "../src/token-cost.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

/** Every path read or listed, to prove when no transcript is. */
const touched = vi.hoisted(() => [] as string[]);
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const spy = (fn: (...args: never[]) => unknown) => (...args: unknown[]) => {
    touched.push(String(args[0]));
    return fn(...(args as never[]));
  };
  return { ...real, readFile: spy(real.readFile as never), readdir: spy(real.readdir as never) };
});

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = new FakeClock().now();
/** The default period's start, and the earlier period's. */
const FROM = NOW - 7 * DAY;
const BEFORE = FROM - 7 * DAY;

type Line = Record<string, unknown> | string;

const ROLE_IDS = { manager: "claude-code", worker: "claude-code", triage: "claude-code" };

/** The Claude source over `projectsDir`, as `transcriptSources` gives it for the default config. */
function claudeOnly(projectsDir: string) {
  const source = claudeTranscripts({ CLAUDE_CONFIG_DIR: dirname(projectsDir) }, "/home/owner");
  return { sources: [source], noUsage: [], unknownRoles: [], runtimeIds: { [source.location]: ["claude-code"] }, roleIds: ROLE_IDS };
}

let nextId = 0;
beforeEach(() => {
  nextId = 0;
});

/** An assistant line with the fields Claude Code writes; `usage` is [new, cached, output]. */
function request(at: number, usage: [unknown, unknown, unknown] = [1, 10, 100], over: Record<string, unknown> = {}): Record<string, unknown> {
  const id = `r${++nextId}`;
  return {
    type: "assistant",
    timestamp: new Date(at).toISOString(),
    requestId: id,
    isSidechain: false,
    message: { id: `m-${id}`, role: "assistant", content: [{ type: "text", text: "made up" }], usage: { input_tokens: usage[0], cache_creation_input_tokens: 0, cache_read_input_tokens: usage[1], output_tokens: usage[2] } },
    ...over,
  };
}

const folderName = (path: string) => path.replace(/[^A-Za-z0-9]/g, "-");

async function put(file: string, lines: readonly Line[], mtime: number): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n"));
  await utimes(file, new Date(mtime), new Date(mtime));
}

interface SessionOptions {
  /** Where the project folder is named after; the cwd by default. */
  readonly folder?: string;
  readonly mtime?: number;
  readonly startedAt?: number;
  readonly cwd?: unknown;
}

async function world() {
  // The real path: macOS's temporary folder is itself behind a link.
  const stateDir = join(await realpath(await tempDir()), "state");
  const projectsDir = join(await tempDir(), "projects");
  await mkdir(stateDir, { recursive: true });
  await mkdir(projectsDir, { recursive: true });
  const dir = (path: string) => join(projectsDir, folderName(path));
  return {
    stateDir,
    projectsDir,
    worker: (ticket: string) => join(stateDir, "worktrees", ticket),
    manager: join(stateDir, "managers", "o", "r", "1"),
    triage: join(stateDir, "triage"),
    /** A session's own transcript: a user line that names the cwd, then `lines`. */
    async session(cwd: string, id: string, lines: readonly Line[], options: SessionOptions = {}) {
      const first = { type: "user", timestamp: new Date(options.startedAt ?? FROM + HOUR).toISOString(), ...("cwd" in options ? { cwd: options.cwd } : { cwd }) };
      const file = join(dir(options.folder ?? cwd), `${id}.jsonl`);
      await put(file, [first, ...lines], options.mtime ?? NOW);
      return file;
    },
    async helper(cwd: string, session: string, id: string, meta: string | undefined, lines: readonly Line[], mtime = NOW) {
      const file = join(dir(cwd), session, "subagents", `agent-${id}.jsonl`);
      await put(file, lines, mtime);
      if (meta !== undefined) await writeFile(file.replace(".jsonl", ".meta.json"), meta);
      return file;
    },
    async read(events: readonly KlyroEvent[] = [], days = 7): Promise<TokenCost> {
      const cost = await readTokenCost({ transcripts: claudeOnly(projectsDir), stateDir, events, now: NOW, days });
      if ("unavailable" in cost) throw new Error(cost.unavailable);
      return cost;
    },
  };
}

function event(type: KlyroEvent["type"], ticket: string, at: number): KlyroEvent {
  return { id: 1, at: new Date(at).toISOString(), type, track: "o/r#1", ticket, detail: "" };
}

const type = (agentType: unknown) => JSON.stringify({ agentType });
const row = (cost: TokenCost, label: string) => cost.rows.find((r) => r.label === label);
const labels = (cost: TokenCost) => cost.rows.map((r) => r.label);
const CONTEXT_TITLE = "Context and compaction (in brackets: the period before):";
const CONTEXT_HEADER = "| Role | Requests | Context per request | Over 200k | Compactions | Requests per compaction | Before | After |";
const SUMMARY_CALL = "The call that writes a compaction's summary is not in any spend here: Claude Code records no usage for it. More compactions mean more of it.";
/** A role's cells in the table "Context and compaction". */
function contextCells(lines: readonly string[], role: string): string[] {
  const table = lines.slice(lines.indexOf(CONTEXT_HEADER));
  return table.find((l) => l.startsWith(`| ${role} |`))?.split(" | ").slice(1).map((c) => c.replace(/ \|$/, "")) ?? [];
}
const printed = (cost: TokenCost, start: string) => tokenCostLines(cost).find((l) => l.startsWith(start));

describe("token cost per role and helper", () => {
  it("puts each role and helper type in its own row, with their sum", async () => {
    const w = await world();
    const at = FROM + DAY;
    await w.session(w.manager, "m", [
      request(at, [5, 50, 500], { message: { id: "x", usage: { input_tokens: 5, cache_creation_input_tokens: 7, cache_read_input_tokens: 50, output_tokens: 500 } } }),
      request(at),
    ]);
    await w.session(w.worker("o/r/2"), "w", [request(at, [1, 2, 3])]);
    await w.helper(w.worker("o/r/2"), "w", "a", type("Explore"), [request(at, [10, 20, 30])]);
    await w.helper(w.worker("o/r/2"), "w", "b", type("Explore"), [request(at, [100, 200, 300])]);
    await w.session(w.triage, "t", [request(at, [4, 0, 6])]);

    const cost = await w.read();
    expect(tokenCostLines(cost).slice(0, 7)).toEqual([
      "| Role | Requests | New input | Cached input | Output | Total | Per merged ticket | Total before |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "| Manager | 2 | 13 | 60 | 600 | 673 | n/a | 0 |",
      "| Worker | 1 | 1 | 2 | 3 | 6 | n/a | 0 |",
      "| Triage | 1 | 4 | 0 | 6 | 10 | n/a | 0 |",
      "| helper: Explore | 2 | 110 | 220 | 330 | 660 | n/a | 0 |",
      "| All | 6 | 128 | 282 | 939 | 1349 | n/a | 0 |",
    ]);
    expect(cost.unreadable).toBe(0);
  });

  it("shows the roles with zeros, and sorts helpers by total, then by name", async () => {
    const w = await world();
    expect(labels(await w.read())).toEqual(["Manager", "Worker", "Triage"]);
    const cwd = w.worker("o/r/2");
    await w.session(cwd, "w", []);
    await w.helper(cwd, "w", "1", type("zz"), [request(NOW - HOUR, [0, 0, 5])]);
    await w.helper(cwd, "w", "2", type("bb"), [request(NOW - HOUR, [0, 0, 1])]);
    await w.helper(cwd, "w", "3", type("aa"), [request(NOW - HOUR, [0, 0, 1])]);
    // Only in the earlier period: still a row.
    await w.helper(cwd, "w", "4", type("old"), [request(FROM - HOUR, [0, 0, 9])]);
    // In neither: none.
    await w.helper(cwd, "w", "5", type("older"), [request(BEFORE - HOUR)]);
    expect(labels(await w.read())).toEqual(["Manager", "Worker", "Triage", "helper: zz", "helper: aa", "helper: bb", "helper: old"]);
  });

  it("tells sessions apart by cwd where project folder names collide, and skips any other", async () => {
    const w = await world();
    const one = w.worker("a-b/c/1");
    const two = w.worker("a/b-c/1");
    expect(folderName(one)).toBe(folderName(two));
    const at = NOW - HOUR;
    await w.session(one, "one", [request(at, [0, 0, 1])]);
    await w.session(join(two, "web", "src"), "two", [request(at, [0, 0, 10])], { folder: two });
    for (const [id, cwd] of [["else", "/somewhere/else"], ["none", undefined], ["number", 7], ["repo", join(w.stateDir, "worktrees", "a")], ["beside", `${w.stateDir}-x/worktrees/a/b/1`]] as const) {
      await w.session(one, id, [request(at, [0, 0, 1000])], { cwd });
      await w.helper(one, id, id, type("Explore"), [request(at, [0, 0, 1000])]);
    }
    // A helper whose session's own transcript is gone.
    await w.helper(one, "gone", "gone", type("Explore"), [request(at)]);
    const events = ["a-b/c#1", "a/b-c#1"].flatMap((t) => [event("pr-opened", t, FROM), event("merged", t, NOW - 1)]);

    const both = await w.read(events);
    expect(labels(both)).toHaveLength(3);
    expect(row(both, "Worker")?.now).toEqual({ requests: 2, newInput: 0, cachedInput: 0, output: 11 });
    expect((await w.read(events.slice(0, 2))).waiting.now).toEqual({ tokens: 1, tickets: 1 });
    expect((await w.read(events.slice(2))).waiting.now).toEqual({ tokens: 10, tickets: 1 });
  });

  it("matches tickets without regard to case, and prints them as the event does", async () => {
    const w = await world();
    const events = [event("claimed", "Own/Repo#3", FROM), event("pr-opened", "Own/Repo#3", FROM + 1), event("merged", "own/repo#3", NOW - 1)];
    expect(printed(await w.read(events), "Spend unknown")).toBe("Spend unknown, no transcript found: Own/Repo#3.");
    await w.session(w.worker("own/repo/3"), "w", [request(NOW - HOUR, [1, 1, 1])]);
    const cost = await w.read(events);
    expect(cost.unknown).toEqual([]);
    expect(cost.waiting.now).toEqual({ tokens: 3, tickets: 1 });
  });

  it("finds transcripts under the state folder's link and its real path, each once", async () => {
    const w = await world();
    const link = join(await tempDir(), "link");
    await symlink(w.stateDir, link);
    await w.session(w.worker("o/r/2"), "real", [request(NOW - HOUR)]);
    await w.session(join(link, "worktrees", "o", "r", "3"), "linked", [request(NOW - HOUR)]);
    for (const stateDir of [link, `${link}/`]) {
      const cost = (await readTokenCost({ transcripts: claudeOnly(w.projectsDir), stateDir, events: [], now: NOW, days: 7 })) as TokenCost;
      expect(row(cost, "Worker")?.now.requests).toBe(2);
    }
  });

  it("counts a Linear ticket's worker and manager, and an old transcript of its worker as known", async () => {
    const w = await world();
    const ticket = "linear:acme:o/r:APP-42";
    await w.session(w.worker("o/r/acme/APP-42"), "w", [request(NOW - HOUR)]);
    await w.session(w.worker("o/r/acme/notes"), "other", [request(NOW - HOUR)]);
    await w.session(join(w.stateDir, "managers", "o", "r", "acme", "APP-1"), "m", [request(NOW - HOUR)]);
    const cost = await w.read([event("claimed", ticket, NOW - 2 * HOUR), event("merged", ticket, NOW - HOUR)]);
    expect(row(cost, "Worker")?.now.requests).toBe(1);
    expect(row(cost, "Manager")?.now.requests).toBe(1);
  });

  it("counts a request once, for the session that started first", async () => {
    const w = await world();
    const at = NOW - HOUR;
    const shared = request(at, [0, 0, 5]);
    const byMessage = request(at, [0, 0, 7], { requestId: undefined });
    // The manager's file sorts first, but its session started later.
    await w.session(w.manager, "a", [shared, byMessage], { startedAt: at - 1 });
    await w.session(w.worker("o/r/2"), "z", [
      shared,
      shared,
      byMessage,
      byMessage,
      request(at, [0, 0, 100], { requestId: 5, message: { id: 6, usage: { output_tokens: 100 } } }),
      request(at, [0, 0, 100], { type: "user" }),
    ], { startedAt: at - 2 });
    const cost = await w.read();
    expect(row(cost, "Worker")?.now).toMatchObject({ requests: 2, output: 12 });
    expect(row(cost, "Manager")?.now.requests).toBe(0);
  });

  it("gives a request to the lower file path when both sessions started together", async () => {
    const w = await world();
    const shared = request(NOW - HOUR);
    await w.session(w.worker("o/r/2"), "w", [shared]);
    await w.helper(w.worker("o/r/2"), "w", "a", type("fork"), [shared]);
    await w.session(w.manager, "m", [shared]);
    const cost = await w.read();
    expect(row(cost, "Manager")?.now.requests).toBe(1);
    expect(cost.rows.reduce((n, r) => n + r.now.requests, 0)).toBe(1);
  });

  it("splits a session between the periods by timestamp", async () => {
    const w = await world();
    await w.session(w.manager, "m", [request(BEFORE - 1), request(BEFORE), request(FROM - 1), request(FROM), request(NOW - 1), request(NOW - 2)]);
    const cost = await w.read();
    expect(row(cost, "Manager")?.now.requests).toBe(3);
    expect(row(cost, "Manager")?.before.requests).toBe(2);
    expect(printed(cost, "| Manager")).toBe("| Manager | 3 | 3 | 30 | 300 | 333 | n/a | 222 |");
  });

  it("names helpers by their type, and cleans it", async () => {
    const w = await world();
    const cwd = w.worker("o/r/2");
    await w.session(cwd, "w", []);
    const metas = [undefined, "{broken", "null", type(5), type("Worker"), type("a|b\\|c\u001b"), type("x".repeat(80))];
    for (const [i, meta] of metas.entries()) await w.helper(cwd, "w", String(i), meta, [request(NOW - HOUR)]);
    const cost = await w.read();
    expect(row(cost, "helper: unknown")?.now.requests).toBe(4);
    expect(row(cost, "Worker")?.now.requests).toBe(0);
    expect(labels(cost).slice(4).sort()).toEqual(["helper: Worker", "helper: a\\|b\\\\\\|c\\u001b", `helper: ${"x".repeat(60)}`]);
    expect(cost.unreadable).toBe(0);
  });

  it("skips lines it cannot use, counts bad values as 0, and repeats no transcript text", async () => {
    const w = await world();
    const at = NOW - HOUR;
    const marker = "MARKER-secret";
    await w.session(w.manager, "m", [
      `{"type":"assistant","text":"${marker}`,
      "null",
      "",
      { type: "assistant", timestamp: new Date(at).toISOString(), requestId: "no-usage", message: { id: "n", content: marker } },
      request(at, [1, 1, 1], { timestamp: undefined }),
      request(at, [1, 1, 1], { timestamp: "soon" }),
      request(at, [marker, -5, 1.5]),
      request(at, [2, 3, 4], { message: { id: "ok", content: [{ type: "text", text: marker }], usage: { input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 } } }),
    ]);
    const cost = await w.read();
    expect(row(cost, "Manager")?.now).toEqual({ requests: 2, newInput: 2, cachedInput: 3, output: 4 });
    expect(JSON.stringify(cost) + tokenCostLines(cost).join("\n")).not.toContain(marker);
  });

  it("divides by the merged tickets, and shortens large numbers", async () => {
    const w = await world();
    await w.session(w.manager, "m", [request(NOW - HOUR, [9999, 10_000, 12_000_000])]);
    expect(printed(await w.read(), "| Manager")).toBe("| Manager | 1 | 9999 | 10k | 12M | 12M | n/a | 0 |");
    const events = [1, 2, 3].map((n) => event("merged", `o/r#${n}`, NOW - n));
    const cost = await w.read([...events, event("merged", "o/r#4", FROM - 1)]);
    expect(cost.merged).toBe(3);
    expect(printed(cost, "| Manager")).toContain("| 12M | 4007k | 0 |");
    expect(printed(cost, "| Worker")).toBe("| Worker | 0 | 0 | 0 | 0 | 0 | 0 | 0 |");
  });
});

describe("what workers spent while their PR waited", () => {
  it("counts the worker and its helpers from pr-opened to merged only", async () => {
    const w = await world();
    const cwd = w.worker("o/r/2");
    const opened = FROM - 2 * HOUR;
    const merged = FROM + 2 * HOUR;
    const around = (n: number) => [request(opened - 1, [0, 0, 1000 * n]), request(opened, [0, 0, n]), request(merged - 1, [0, 0, 2 * n]), request(merged, [0, 0, 1000 * n])];
    await w.session(cwd, "w", around(1));
    await w.helper(cwd, "w", "a", type("Explore"), around(10));
    // The manager's own work in the span is not the worker's.
    await w.session(w.manager, "m", [request(FROM)]);
    await w.session(w.worker("o/r/3"), "no-pr", [request(FROM, [0, 0, 5000])]);
    const events = [
      event("claimed", "o/r#2", opened - DAY),
      event("pr-opened", "o/r#2", opened),
      event("pr-opened", "o/r#2", FROM + HOUR),
      event("merged", "o/r#2", merged),
      event("merged", "o/r#3", merged),
      event("pr-opened", "o/r#4", opened),
      event("merged", "o/r#4", merged),
    ];
    const cost = await w.read(events);
    expect(printed(cost, "Spent by workers")).toBe("Spent by workers after their PR was ready and before it merged: 33 tokens on 1 merged tickets (before: 0 on 0).");
    expect(cost.merged).toBe(3);
  });

  it("gives a ticket to the period it merged in", async () => {
    const w = await world();
    await w.session(w.worker("o/r/2"), "w", [request(BEFORE - HOUR, [0, 0, 4]), request(FROM - 3 * HOUR, [0, 0, 5])]);
    const cost = await w.read([event("pr-opened", "o/r#2", BEFORE - DAY), event("merged", "o/r#2", FROM - 1)]);
    expect(cost.waiting).toEqual({ now: { tokens: 0, tickets: 0 }, before: { tokens: 9, tickets: 1 } });
  });

  it("names the tickets without a transcript, once each", async () => {
    const w = await world();
    await w.session(w.worker("o/r/3"), "w", []);
    const events = [
      event("claimed", "o/r#1", NOW - DAY),
      event("claimed", "o/r#2", BEFORE - DAY),
      event("pr-opened", "o/r#2", BEFORE - DAY),
      event("merged", "o/r#2", NOW - DAY),
      event("claimed", "o/r#3", NOW - DAY),
      event("claimed", "o/r#1", NOW - HOUR),
      event("pr-opened", "o/r#9", NOW - HOUR),
      event("claimed", "o/r#8", BEFORE - 1),
    ];
    const cost = await w.read(events);
    expect(printed(cost, "Spend unknown")).toBe("Spend unknown, no transcript found: o/r#1, o/r#2.");
    expect(printed(cost, "The period before")).toBeUndefined();
    expect(printed(await w.read(events.slice(4, 5)), "Spend unknown")).toBeUndefined();

    const earlier = [event("claimed", "o/r#5", FROM - 1), event("claimed", "o/r#3", FROM - 1)];
    expect(printed(await w.read(earlier), "The period before")).toBe("The period before is incomplete: no transcript found for 1 ticket.");
    expect(printed(await w.read([...earlier, event("merged", "o/r#6", BEFORE)]), "The period before")).toBe("The period before is incomplete: no transcript found for 2 tickets.");
  });

  it("does not sum a file last changed before the earlier period, but knows its ticket has one", async () => {
    const w = await world();
    const cwd = w.worker("o/r/2");
    // Its timestamps are in the period, so only the file's age can leave it out.
    await w.session(cwd, "old", [request(NOW - HOUR, [0, 0, 1000])], { mtime: BEFORE - 1 });
    const events = [event("pr-opened", "o/r#2", BEFORE - DAY), event("merged", "o/r#2", NOW - 1)];
    const cost = await w.read(events);
    expect(row(cost, "Worker")?.now.requests).toBe(0);
    expect(cost.unknown).toEqual([]);
    expect(cost.waiting.now).toEqual({ tokens: 0, tickets: 1 });

    await w.helper(cwd, "old", "new", type("Explore"), [request(NOW - HOUR, [0, 0, 6])]);
    await w.helper(cwd, "old", "stale", type("Stale"), [request(NOW - HOUR, [0, 0, 6])], BEFORE - 1);
    const later = await w.read(events);
    expect(labels(later)).toEqual(["Manager", "Worker", "Triage", "helper: Explore"]);
    expect(row(later, "Worker")?.now.requests).toBe(0);
    expect(later.waiting.now).toEqual({ tokens: 6, tickets: 1 });
    // Without an event the new helper alone still brings the session's cwd.
    expect(labels(await w.read())).toContain("helper: Explore");
  });
});

describe("a folder that cannot be searched", () => {
  it("counts its transcript once", async () => {
    const w = await world();
    const folder = dirname(await w.session(w.worker("o/r/2"), "w", [request(NOW - HOUR)]));
    await chmod(folder, 0o400);
    try {
      const cost = await w.read([event("claimed", "o/r#2", NOW - DAY)]);
      expect(cost.unreadable).toBe(1);
      expect(cost.unknown).toEqual(["o/r#2"]);
    } finally {
      await chmod(folder, 0o700);
    }
  });
});

describe("the report's places", () => {
  async function setup() {
    const paths = await tempPaths();
    const claude = await tempDir();
    const clock = new FakeClock();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC" }));
    let out = "";
    const cli = async (...args: string[]) => {
      out = "";
      await buildProgram({
        env: { CLAUDE_CONFIG_DIR: claude },
        paths,
        clock,
        run: fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run,
        out: (t) => {
          out += t;
        },
        fail: () => {},
        interactive: async () => 0,
      })
        .exitOverride()
        .parseAsync(["node", "klyro", ...args]);
      return out;
    };
    const projects = join(claude, "projects");
    const transcript = async (cwd: string, id: string) => {
      const file = join(projects, folderName(cwd), `${id}.jsonl`);
      await put(file, [request(NOW - HOUR, [1, 2, 3], { cwd })], NOW);
      return file;
    };
    return { paths, projects, clock, cli, transcript, worker: join(paths.stateDir, "worktrees", "o", "r", "2"), triage: join(paths.stateDir, "triage") };
  }

  const tree = async (dir: string) => (await readdir(dir, { recursive: true }).catch(() => [] as string[])).sort();

  it("follows the triage cost in the scorecard", async () => {
    const s = await setup();
    await s.transcript(s.worker, "w");
    const text = await s.cli("scorecard");
    expect(text).toMatch(/## Triage cost\n\n- No triage runs\.\n\n## Token cost\n\n\| Role \|/);
    expect(text).toContain("| Worker | 1 | 1 | 2 | 3 | 6 | n/a | 0 |");
  });

  it("says why it is not available, and the scorecard is still written", async () => {
    const s = await setup();
    const text = await s.cli("scorecard");
    const reason = `there is no Claude Code transcripts folder at ${s.projects} (ENOENT); check CLAUDE_CONFIG_DIR if Claude Code keeps its files elsewhere`;
    expect(text).toContain(`## Token cost\n\nNot available: ${reason}.\n`);
    expect(text).toContain("scorecard: wrote ");
    await expect(s.cli("stats", "--cost")).rejects.toThrow(reason);
    await mkdir(s.projects);
    await chmod(s.projects, 0o000);
    await expect(s.cli("stats", "--cost")).rejects.toThrow(`Claude Code's transcripts folder ${s.projects} cannot be read (EACCES); check its permissions`);
  });

  it("reads no transcript while no scorecard is due", async () => {
    const s = await setup();
    await s.transcript(s.worker, "w");
    await s.transcript(s.triage, "t");
    await mkdir(s.paths.stateDir, { recursive: true });
    await writeFile(join(s.paths.stateDir, "triage-runs.jsonl"), `${JSON.stringify({ at: NOW - 2 * HOUR, pending: 1 })}\n`);
    const inProjects = () => touched.filter((p) => p.startsWith(s.projects));
    touched.length = 0;
    expect(await s.cli("scorecard", "--if-due")).toContain("scorecard: wrote ");
    expect(inProjects().length).toBeGreaterThan(0);
    touched.length = 0;
    expect(await s.cli("scorecard", "--if-due")).toContain("a scorecard from the last 7 days exists");
    expect(inProjects()).toEqual([]);
  });

  it("counts a transcript it cannot read, and the rest still counts", async () => {
    const s = await setup();
    await s.transcript(s.worker, "w");
    expect(await s.cli("stats", "--cost")).not.toContain("could not be read");
    // A session folder without `subagents` is no error.
    await mkdir(join(s.projects, folderName(s.worker), "w"));
    expect(await s.cli("stats", "--cost")).not.toContain("could not be read");
    const locked = await s.transcript(s.worker, "locked");
    await chmod(locked, 0o000);
    const text = await s.cli("stats", "--cost");
    expect(text).toContain("\n1 transcript could not be read.\n");
    expect(text).toContain("| Worker | 1 |");
    await chmod(await s.transcript(s.worker, "locked2"), 0o000);
    expect(await s.cli("stats", "--cost")).toContain("\n2 transcripts could not be read.\n");
  });

  it("prints the report with `klyro stats --cost`, and writes nothing", async () => {
    const s = await setup();
    await s.transcript(s.worker, "w");
    const before = await tree(s.paths.stateDir);
    expect(await s.cli("stats", "--cost")).toMatch(/^The last 7 days, against the 7 days before\.\n\n\| Role \|[\s\S]*\| All \| 1 \|[\s\S]*\nSpent by workers after their PR was ready/);
    expect(await s.cli("stats", "--cost", "--days", "30")).toMatch(/^The last 30 days, against the 30 days before\.\n/);
    expect(await tree(s.paths.stateDir)).toEqual(before);
  });

  it("shows the spend by runtime and model after the role table, in both places", async () => {
    const s = await setup();
    await s.transcript(s.worker, "w");
    for (const args of [["scorecard"], ["stats", "--cost"]]) {
      expect(await s.cli(...args)).toMatch(/\n\| All \|[\s\S]*\n\nBy runtime and model:\n\n\| Role \| Runtime \| Model \| Requests \| New input \| Cached input \| Output \| Total \| Weighted \| Cached share \| Weighted per merged ticket \| Total before \|\n/);
    }
  });

  it("reads a FIFO in place of the recorded starts as absent, without waiting", async () => {
    const s = await setup();
    await s.transcript(s.worker, "w");
    await mkdir(s.paths.stateDir, { recursive: true });
    expect((await runProcess("mkfifo", [sessionRuntimesFile(s.paths.stateDir)])).code).toBe(0);
    expect(await s.cli("stats", "--cost")).toContain("\n| Worker | claude-code | unknown | 1 | 1 | 2 | 3 | 6 | unknown | unknown | unknown | 0 |\n");
  });

  it("refuses no report, both reports and a bad period", async () => {
    const s = await setup();
    for (const args of [[], ["--cost", "--helpers"]]) await expect(s.cli("stats", ...args)).rejects.toThrow("choose one report: `klyro stats --cost` or `klyro stats --helpers`");
    for (const days of ["0", "91", "x"]) await expect(s.cli("stats", "--cost", "--days", days)).rejects.toThrow("--days must be a whole number from 1 to 90");
  });

  it("fails when a track's events cannot be read, instead of printing wrong ticket numbers", async () => {
    const s = await setup();
    await s.transcript(s.worker, "w");
    const ref = parseTicketRef("o/r#1");
    await trackRegistry(s.paths).add(parseTicketRef("o/r#1"), new Date(NOW));
    expect(await s.cli("stats", "--cost")).toContain("| Worker | 1 |");
    await mkdir(join(s.paths.stateDir, "events", `${trackKey(ref)}.jsonl`), { recursive: true });
    await expect(s.cli("stats", "--cost")).rejects.toThrow("EISDIR");
  });

  it("agrees with the scorecard on the merged tickets", async () => {
    const w = await world();
    const events = [event("merged", "o/r#1", FROM), event("merged", "o/r#1", NOW - 1), event("merged", "o/r#2", FROM - 1), event("merged", "o/r#2", NOW - 1), event("merged", "o/r#3", NOW - 1)];
    const empty = { list: async () => [] };
    const { text } = await writeScorecard({
      registry: { list: async () => [{ ref: parseTicketRef("o/r#1") }] as never },
      events: { read: async () => events },
      decisions: empty,
      friction: { read: async () => [] },
      findings: { list: async () => [] },
      clock: new FakeClock(),
      stateDir: w.stateDir,
      timeZone: "UTC",
      transcripts: claudeOnly(w.projectsDir),
    });
    expect(text).toContain("- Tickets merged: 2 (before: 1).");
    expect((await w.read(events)).merged).toBe(2);
  });
});

describe("a runtime that reports no token usage", () => {
  it("prints unknown, never 0, for its roles and leaves them out of All", async () => {
    const w = await world();
    const at = FROM + DAY;
    await w.session(w.manager, "m", [request(at, [1, 2, 3])]);
    await w.session(w.worker("o/r/2"), "w", [request(at, [10, 20, 30])]);
    const transcripts = { ...claudeOnly(w.projectsDir), noUsage: ["fake"], unknownRoles: ["worker" as const], roleIds: { ...ROLE_IDS, worker: "fake" } };
    const cost = (await readTokenCost({ transcripts, stateDir: w.stateDir, events: [], now: NOW, days: 7 })) as TokenCost;
    expect(cost.unknownRoles).toEqual(["Worker"]);
    const worker = printed(cost, "| Worker |");
    expect(worker).toBe("| Worker | unknown | unknown | unknown | unknown | unknown | unknown | unknown |");
    expect(worker).not.toContain("| 0 |");
    expect(printed(cost, "| All |")).toBe("| All | 1 | 1 | 2 | 3 | 6 | n/a | 0 |");
    const lines = tokenCostLines(cost);
    expect(lines[lines.indexOf(CONTEXT_TITLE) - 2]).toBe("Spend unknown, runtime fake reports no token usage.");
  });

  it("leaves out the helpers an unknown role's sessions started", async () => {
    const w = await world();
    const at = FROM + DAY;
    await w.session(w.manager, "m", [request(at, [1, 2, 3])]);
    await w.session(w.worker("o/r/2"), "w", [request(at, [10, 20, 30])]);
    await w.helper(w.worker("o/r/2"), "w", "a", type("Explore"), [request(at, [100, 200, 300])]);
    const transcripts = { ...claudeOnly(w.projectsDir), noUsage: ["fake"], unknownRoles: ["worker" as const], roleIds: { ...ROLE_IDS, worker: "fake" } };
    const cost = (await readTokenCost({ transcripts, stateDir: w.stateDir, events: [], now: NOW, days: 7 })) as TokenCost;
    expect(labels(cost)).toEqual(["Manager", "Worker", "Triage"]);
    expect(printed(cost, "| All |")).toBe("| All | 1 | 1 | 2 | 3 | 6 | n/a | 0 |");
  });

  it("with no source at all, reads nothing and prints every role as unknown", async () => {
    const w = await world();
    await w.session(w.worker("o/r/2"), "w", [request(FROM + DAY)]);
    touched.length = 0;
    const transcripts = { sources: [], noUsage: ["fake"], unknownRoles: ["manager" as const, "worker" as const, "triage" as const], runtimeIds: {}, roleIds: { manager: "fake", worker: "fake", triage: "fake" } };
    const cost = (await readTokenCost({ transcripts, stateDir: w.stateDir, events: [event("claimed", "o/r#2", NOW - DAY)], now: NOW, days: 7 })) as TokenCost;
    expect(touched.filter((p) => p.startsWith(w.projectsDir))).toEqual([]);
    expect(cost.unknownRoles).toEqual(["Manager", "Worker", "Triage"]);
    for (const role of ["Manager", "Worker", "Triage"]) expect(printed(cost, `| ${role} |`)).toBe(`| ${role} | ${Array(7).fill("unknown").join(" | ")} |`);
    expect(tokenCostLines(cost).join("\n")).not.toContain("no transcript found");
    expect(printed(cost, "| All |")).toBe(`| All | ${Array(7).fill("unknown").join(" | ")} |`);
  });

  it("gives the reason of the first source that cannot be listed", async () => {
    const w = await world();
    const missing = join(await tempDir(), "projects");
    const transcripts = { ...claudeOnly(w.projectsDir), sources: [...claudeOnly(w.projectsDir).sources, ...claudeOnly(missing).sources] };
    expect(await readTokenCost({ transcripts, stateDir: w.stateDir, events: [], now: NOW, days: 7 })).toEqual({
      unavailable: `there is no Claude Code transcripts folder at ${missing} (ENOENT); check CLAUDE_CONFIG_DIR if Claude Code keeps its files elsewhere`,
    });
  });

  it("adds a line only when a runtime reports no usage", async () => {
    const w = await world();
    const cost = await w.read();
    const lines = tokenCostLines(cost);
    expect(lines.join("\n")).not.toContain("reports no token usage");
    const at = lines.indexOf(CONTEXT_TITLE) - 1;
    expect(tokenCostLines({ ...cost, noUsage: ["fake"] })).toEqual([...lines.slice(0, at), "", "Spend unknown, runtime fake reports no token usage.", ...lines.slice(at)]);
  });
});

describe("helpers run through klyro helper", () => {
  const run = (helper: string, runtime: string, result: string, at = NOW - DAY) => ({ at, ms: 1_000, session: "s1", role: "worker", ref: "o/r#2", helper, runtime, result });
  const put = (stateDir: string, runs: readonly object[]) => writeFile(helperRunsFile(stateDir), runs.map((r) => `${JSON.stringify(r)}\n`).join(""));

  it("adds one line for the runs that started, and changes nothing else", async () => {
    const w = await world();
    await w.session(w.worker("o/r/2"), "w", [request(FROM + DAY)]);
    const read = async () => tokenCostLines({ ...(await w.read()), noUsage: ["fake"] });
    const without = await read();
    await put(w.stateDir, [run("klyro-code-reviewer", "cx", "refused"), run("klyro-code-reviewer", "cx", "ok", FROM - 1)]);
    expect(await read()).toEqual(without);
    await put(w.stateDir, [
      { ...run("klyro-security-reviewer", "second", "stopped"), role: "triage", ref: "friction" },
      ...["ok", "failed", "failed", "stopped", "refused"].map((result) => run("klyro-code-reviewer", "cx", result)),
    ]);
    const lines = await read();
    const line = "Spend unknown, helpers run through klyro helper: klyro-code-reviewer on cx (4 runs, 2 failed), klyro-security-reviewer on second (1 run).";
    const at = without.indexOf("Spend unknown, runtime fake reports no token usage.") + 1;
    expect(at).toBeGreaterThan(0);
    expect(lines).toEqual([...without.slice(0, at), "", line, ...without.slice(at)]);
  });

  it("says so when the record is there and cannot be read", async () => {
    const line = "Spend unknown, helpers run through klyro helper: helper-runs.jsonl could not be read.";
    const w = await world();
    await mkdir(helperRunsFile(w.stateDir));
    expect(tokenCostLines(await w.read())).toContain(line);
    const linked = await world();
    await writeFile(join(linked.stateDir, "other"), "");
    await symlink(join(linked.stateDir, "other"), helperRunsFile(linked.stateDir));
    expect(tokenCostLines(await linked.read())).toContain(line);
  });

  it("is in the scorecard's section too", async () => {
    const w = await world();
    await put(w.stateDir, [run("klyro-code-reviewer", "cx", "ok")]);
    const empty = { list: async () => [] };
    const { text } = await writeScorecard({
      registry: empty, events: { read: async () => [] }, decisions: empty, friction: { read: async () => [] }, findings: empty,
      clock: new FakeClock(), stateDir: w.stateDir, timeZone: "UTC", transcripts: claudeOnly(w.projectsDir),
    });
    expect(text?.split("## Token cost")[1]).toContain("\nSpend unknown, helpers run through klyro helper: klyro-code-reviewer on cx (1 run).\n");
  });
});

describe("one-shot calls", () => {
  const HEADER = "| Purpose | Runtime | Model | Calls | Failed | New input | Cached input | Output | Total | Total before |";
  type Usage = readonly [number, number, number];
  const call = (runtime: string, model: string | null, spent?: Usage, over: Record<string, unknown> = {}) => ({
    at: NOW - DAY, ms: 1_000, purpose: "blind-pick", runtime, model, result: "ok",
    ...(spent !== undefined ? { spent: { newInput: spent[0], cachedInput: spent[1], output: spent[2] } } : {}), ...over,
  });
  const EARLIER = { at: FROM - 1 };
  /** The report without the calls, and the lines they add to it. */
  async function added(calls: readonly object[]) {
    const w = await world();
    await w.session(w.worker("o/r/2"), "w", [request(FROM + DAY)]);
    const without = tokenCostLines(await w.read());
    await writeFile(askRunsFile(w.stateDir), calls.map((c) => `${JSON.stringify(c)}\n`).join(""));
    const lines = tokenCostLines(await w.read());
    const at = without.indexOf(CONTEXT_TITLE) - 1;
    const extra = lines.length - without.length;
    // Every other line, the All row's too, stays as it is.
    expect([...lines.slice(0, at), ...lines.slice(at + extra)]).toEqual(without);
    return lines.slice(at, at + extra);
  }
  const rows = (lines: readonly string[]) => lines.filter((l) => l.startsWith("| blind pick |"));
  const notes = (lines: readonly string[]) => lines.filter((l) => l.startsWith("Spend unknown"));

  it("shows them by runtime and model over both periods, the most calls first", async () => {
    expect(
      await added([
        call("cx", "gpt-5.5", [100, 200, 300], EARLIER),
        call("cx", "gpt-5.5", [1, 2, 3], { result: "failed" }),
        call("cx", "gpt-5.5", [10_000, 20, 30]),
        call("claude-code", null, [4, 5, 6]),
        call("before-only", "m", [7, 8, 9], EARLIER),
        // The edges: the period's start is in it; now itself and what is before the earlier period are in neither.
        call("claude-code", "opus", [1, 1, 1], { at: FROM }),
        call("claude-code", "opus", [1, 1, 1], { at: BEFORE }),
        call("never", "m", [1, 1, 1], { at: NOW }),
        call("never", "m", [1, 1, 1], { at: BEFORE - 1 }),
      ]),
    ).toEqual([
      "",
      "One-shot calls:",
      "",
      HEADER,
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| blind pick | cx | gpt-5.5 | 2 | 1 | 10k | 22 | 33 | 10k | 600 |",
      "| blind pick | claude-code | default | 1 | 0 | 4 | 5 | 6 | 15 | 0 |",
      "| blind pick | claude-code | opus | 1 | 0 | 1 | 1 | 1 | 3 | 3 |",
      "| blind pick | before-only | m | 0 | 0 | 0 | 0 | 0 | 0 | 24 |",
    ]);
  });

  it("says unknown where no call of a period has its spend", async () => {
    const lines = await added([call("cx", "a"), call("cx", "a", [1, 1, 1], EARLIER), call("cx", "b", [1, 1, 1]), call("cx", "b", undefined, EARLIER)]);
    expect(rows(lines)).toEqual([
      "| blind pick | cx | a | 1 | 0 | unknown | unknown | unknown | unknown | 3 |",
      "| blind pick | cx | b | 1 | 0 | 1 | 1 | 1 | 3 | unknown |",
    ]);
    expect(notes(lines)).toEqual([]);
  });

  it("says how many calls have no spend, and marks the total before", async () => {
    const lines = await added([
      call("cx", null, [1, 2, 3]), call("cx", null, [1, 2, 3]), call("cx", null, undefined, { result: "failed" }),
      call("cx", null, [5, 5, 5], EARLIER), call("cx", null, undefined, EARLIER),
    ]);
    expect(lines.slice(5)).toEqual(["| blind pick | cx | default | 3 | 1 | 2 | 4 | 6 | 12 | 15+ |", "", "Spend unknown for 1 of 3 calls of the blind pick on cx (default)."]);
  });

  it("stops at 20 rows, whatever the record holds", async () => {
    const lines = await added(Array.from({ length: 25 }, (_, i) => `m${i + 10}`).flatMap((model) => [call("cx", model, [1, 1, 1]), call("cx", model)]));
    expect(rows(lines)).toHaveLength(20);
    expect(lines.filter((l) => l.startsWith("and "))).toEqual(["and 5 more"]);
    // A blank line ends the table before it.
    expect(lines[lines.indexOf("and 5 more") - 1]).toBe("");
    expect(notes(lines)).toHaveLength(20);
    expect(notes(lines).at(-1)).toBe("Spend unknown for 1 of 2 calls of the blind pick on cx (m29).");
  });

  it("keeps a crafted model in its cell", async () => {
    const [line, ...others] = rows(await added([call("cx", `a | b\n| c |${"x".repeat(5_000)}`, [1, 1, 1])]));
    expect(others).toEqual([]);
    const cells = line?.slice(2, -2).split(" | ") ?? [];
    expect(cells).toHaveLength(HEADER.slice(2, -2).split(" | ").length);
    expect(cells[2]).toMatch(/^a\?+b/);
    expect(cells[2]?.length).toBeLessThanOrEqual(60);
  });

  it("adds nothing when no call was recorded in either period", async () => {
    expect(await added([])).toEqual([]);
    expect(await added([call("cx", null, [1, 1, 1], { at: BEFORE - 1 })])).toEqual([]);
  });

  it("says so when the record is there and cannot be read", async () => {
    const w = await world();
    await mkdir(askRunsFile(w.stateDir));
    expect(tokenCostLines(await w.read())).toContain("Spend unknown, one-shot calls: ask-runs.jsonl could not be read.");
  });
});

describe("by runtime and model", () => {
  const HEADER = "| Role | Runtime | Model | Requests | New input | Cached input | Output | Total | Weighted | Cached share | Weighted per merged ticket | Total before |";
  /** `claude-code` for the manager and triage, `second` for the worker, both on Claude Code's own folder. */
  const TWO = { runtimes: { second: { kind: "claude-code", command: "claude-second" } }, sessions: { worker: { runtime: "second" } } };
  const AT = FROM + DAY;

  async function twoWorld(config: Record<string, unknown> = TWO, resolveStub?: (id: string, real: AgentRuntime) => AgentRuntime) {
    const w = await world();
    const parsed = parseConfig(config);
    const transcripts = transcriptSources(parsed, { CLAUDE_CONFIG_DIR: dirname(w.projectsDir) }, "/home/owner", (id) => {
      const real = resolveRuntime(parsed, id);
      return resolveStub?.(id, real) ?? real;
    });
    return {
      ...w,
      /** Writes `session-runtimes.jsonl`; a string is written as is. */
      starts: (...lines: Line[]) => writeFile(sessionRuntimesFile(w.stateDir), lines.map((l) => (typeof l === "string" ? l : `${JSON.stringify(l)}\n`)).join("")),
      lines: async (stateDir = w.stateDir) => tokenCostLines((await readTokenCost({ transcripts, stateDir, events: [], now: NOW, days: 7 })) as TokenCost),
    };
  }

  /** A request by `model`; its line has none when it is undefined. */
  const by = (model: unknown, usage: [number, number, number], at = AT) => {
    const line = request(at, usage);
    return { ...line, message: { ...(line.message as object), ...(model !== undefined ? { model } : {}) } };
  };
  /** The second table's rows. */
  const table = (lines: readonly string[]) => (lines.includes(HEADER) ? lines.slice(lines.indexOf(HEADER) + 2, lines.indexOf("", lines.indexOf(HEADER))) : []);
  /** Runtime and model of each row. */
  const named = (lines: readonly string[]) => table(lines).map((l) => l.split(" | ").slice(1, 3).join(" "));

  it("shows each role's and helper's runtime and models, and leaves the role table as it is", async () => {
    const w = await twoWorld();
    const cwd = w.worker("o/r/2");
    await w.session(w.manager, "m", [by("claude-opus-5-5", [1, 10, 100]), by("claude-opus-5-5", [12, 50, 500])]);
    await w.session(cwd, "w", [by("claude-haiku-5-5", [1, 2, 3]), by("claude-sonnet-5-5", [10, 20, 30]), by("claude-haiku-5-5", [0, 0, 7], BEFORE + DAY)]);
    await w.helper(cwd, "w", "a", type("Explore"), [by("claude-haiku-5-5", [4, 5, 6])]);
    await w.starts({ at: BEFORE, cwd: w.manager, runtime: "claude-code" }, { at: BEFORE, cwd, runtime: "second" });
    const lines = await w.lines();
    expect(lines.slice(0, lines.indexOf(CONTEXT_TITLE))).toEqual([
      "| Role | Requests | New input | Cached input | Output | Total | Per merged ticket | Total before |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "| Manager | 2 | 13 | 60 | 600 | 673 | n/a | 0 |",
      "| Worker | 2 | 11 | 22 | 33 | 66 | n/a | 7 |",
      "| Triage | 0 | 0 | 0 | 0 | 0 | n/a | 0 |",
      "| helper: Explore | 1 | 4 | 5 | 6 | 15 | n/a | 0 |",
      "| All | 5 | 28 | 87 | 639 | 754 | n/a | 7 |",
      "",
      "Spent by workers after their PR was ready and before it merged: 0 tokens on 0 merged tickets (before: 0 on 0).",
      "",
    ]);
    expect(lines.slice(lines.indexOf("By runtime and model:"))).toEqual([
      "By runtime and model:",
      "",
      HEADER,
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| Manager | claude-code | claude-opus-5-5 | 2 | 13 | 60 | 600 | 673 | 3016 (0) | 0% (n/a) | n/a (n/a) | 0 |",
      "| Worker | second | claude-sonnet-5-5 | 1 | 10 | 20 | 30 | 60 | 161 (0) | 1% (n/a) | n/a (n/a) | 0 |",
      "| Worker | second | claude-haiku-5-5 | 1 | 1 | 2 | 3 | 6 | 16 (35) | 1% (0%) | n/a (n/a) | 7 |",
      "| helper: Explore | second | claude-haiku-5-5 | 1 | 4 | 5 | 6 | 15 | 35 (0) | 1% (n/a) | n/a (n/a) | 0 |",
      "",
      "Weighted: in uncached input tokens of the same model, by the ratios of Anthropic's price list of 28 December 2026. Not a price.",
      "",
      "Merged tickets: 0 (before: 0).",
    ]);
  });

  it("orders equal totals by the earlier period, then by name", async () => {
    const w = await twoWorld({});
    await w.session(w.manager, "m", [by("b", [1, 1, 1]), by("a", [1, 1, 1]), by("c", [1, 1, 1]), by("c", [1, 1, 1], BEFORE + DAY)]);
    expect(named(await w.lines())).toEqual(["claude-code c", "claude-code a", "claude-code b"]);
  });

  it("cleans and cuts the model, and counts a request without one as unknown", async () => {
    const w = await twoWorld({});
    const models = ["a|b", "[x](https://e.com)", "<synthetic>", "unknown", "x".repeat(200), "é😀", undefined, "", 7, null];
    await w.session(w.manager, "m", models.map((m, i) => by(m, [0, 0, 100 - i])));
    const lines = await w.lines();
    // unknown, no model, an empty one, and two that are no text share a row.
    expect(table(lines)[0]).toBe("| Manager | claude-code | unknown | 5 | 0 | 0 | 467 | 467 | unknown | unknown | unknown | 0 |");
    expect(named(lines).slice(1)).toEqual(["a?b", "?x??https://e.com?", "?synthetic?", "x".repeat(60), "??"].map((m) => `claude-code ${m}`));
  });

  it("takes the latest start at or before the transcript's, and never falls back to an older one", async () => {
    const w = await twoWorld();
    const start = FROM + HOUR;
    await w.session(w.manager, "m", [by("m", [1, 1, 1])], { startedAt: start });
    const runtime = async () => named(await w.lines())[0];
    // Two ids share the folder and nothing names the session's.
    expect(await runtime()).toBe("unknown m");
    await w.starts({ at: start + 1, cwd: w.manager, runtime: "second" });
    expect(await runtime()).toBe("unknown m");
    await w.starts({ at: start, cwd: w.manager, runtime: "second" }, { at: start - 5, cwd: w.manager, runtime: "claude-code" }, { at: start + 1, cwd: w.manager, runtime: "claude-code" });
    expect(await runtime()).toBe("second m");
    await w.starts({ at: start - 5, cwd: w.manager, runtime: "second" }, { at: start - 1, cwd: w.manager, runtime: "gone" });
    expect(await runtime()).toBe("unknown m");
  });

  it("uses the only configured runtime when no start is recorded", async () => {
    const w = await twoWorld({});
    await w.session(w.manager, "m", [by("m", [1, 1, 1])]);
    await w.session(w.worker("o/r/2"), "w", [by("m", [1, 1, 1])]);
    await w.session(w.triage, "t", [by("m", [1, 1, 1])]);
    expect(named(await w.lines())).toEqual(Array(3).fill("claude-code m"));
  });

  it("does not use a start whose runtime keeps its transcripts elsewhere", async () => {
    const elsewhere = join(await tempDir(), "projects");
    await mkdir(elsewhere);
    const config = { runtimes: { ...TWO.runtimes, third: { kind: "claude-code" } }, sessions: { worker: { runtime: "second" }, triage: { runtime: "third" } } };
    const w = await twoWorld(config, (id, real) => (id === "third" ? { ...real, transcripts: () => claudeTranscripts({ CLAUDE_CONFIG_DIR: dirname(elsewhere) }, "/h") } : real));
    await w.session(w.manager, "m", [by("m", [1, 1, 1])]);
    await w.starts({ at: FROM, cwd: w.manager, runtime: "third" });
    expect(named(await w.lines())).toEqual(["unknown m"]);
  });

  it("does not use the start of a folder above the transcript's", async () => {
    const w = await twoWorld();
    const cwd = w.worker("o/r/2");
    await w.session(join(cwd, "src"), "w", [by("m", [1, 1, 1])]);
    await w.starts({ at: FROM, cwd, runtime: "second" });
    expect(named(await w.lines())).toEqual(["unknown m"]);
  });

  it("matches a start written with the state folder's link to a transcript with its real path", async () => {
    const w = await twoWorld();
    const link = join(await realpath(await tempDir()), "link");
    await symlink(w.stateDir, link);
    await w.session(w.manager, "m", [by("m", [1, 1, 1])]);
    await w.starts({ at: FROM, cwd: join(link, "managers", "o", "r", "1"), runtime: "second" });
    expect(named(await w.lines(link))).toEqual(["second m"]);
  });

  it("reads a start at the end of a file larger than it reads", async () => {
    const w = await twoWorld();
    await w.session(w.manager, "m", [by("m", [1, 1, 1])]);
    const filler = `${JSON.stringify({ at: FROM, cwd: "/elsewhere", runtime: "claude-code", pad: "x".repeat(1000) })}\n`;
    await w.starts(filler.repeat(Math.ceil(SESSION_RUNTIMES_READ_BYTES / filler.length) + 10), { at: FROM, cwd: w.manager, runtime: "second" });
    expect((await stat(sessionRuntimesFile(w.stateDir))).size).toBeGreaterThan(SESSION_RUNTIMES_READ_BYTES);
    expect(named(await w.lines())).toEqual(["second m"]);
  });

  it("skips a line that is torn or holds anything but a start", async () => {
    const w = await twoWorld();
    await w.session(w.manager, "m", [by("m", [1, 1, 1])]);
    const cwd = w.manager;
    await w.starts(
      { at: FROM, cwd, runtime: "second" },
      { at: "x", cwd, runtime: "claude-code" },
      { at: FROM, cwd: 7, runtime: "claude-code" },
      { at: FROM, cwd, runtime: "a|b" },
      { at: FROM, cwd, runtime: "<b>x</b>" },
      "null\n[]\nnot json\n",
      JSON.stringify({ at: FROM, cwd, runtime: "claude-code" }).slice(0, -3),
    );
    const lines = await w.lines();
    expect(named(lines)).toEqual(["second m"]);
    for (const text of ["a|b", "<b>"]) expect(lines.join("\n")).not.toContain(text);
  });

  it("reads a link in the file's place as absent", async () => {
    const w = await twoWorld();
    await w.session(w.manager, "m", [by("m", [1, 1, 1])]);
    const target = join(await tempDir(), "target");
    await writeFile(target, `${JSON.stringify({ at: FROM, cwd: w.manager, runtime: "second" })}\n`);
    await symlink(target, sessionRuntimesFile(w.stateDir));
    expect(named(await w.lines())).toEqual(["unknown m"]);
  });

  it("gives a role whose runtime reports no usage one unknown row with its runtime", async () => {
    const without = (_id: string, { transcripts: _transcripts, ...rest }: AgentRuntime): AgentRuntime => rest;
    const w = await twoWorld(TWO, (id, real) => (id === "second" ? without(id, real) : real));
    await w.session(w.manager, "m", [by("m", [1, 1, 1])]);
    await w.session(w.worker("o/r/2"), "w", [by("m", [1, 1, 1])]);
    expect(table(await w.lines()).filter((l) => l.startsWith("| Worker |"))).toEqual([`| Worker | second | ${Array(10).fill("unknown").join(" | ")} |`]);
    // Every role unknown: no second table.
    const none = await twoWorld(TWO, without);
    await none.session(none.manager, "m", [by("m", [1, 1, 1])]);
    expect((await none.lines()).join("\n")).not.toContain("By runtime and model:");
  });

  it("is left out when nothing was spent in either period", async () => {
    const w = await twoWorld();
    await w.session(w.manager, "m", [by("m", [1, 1, 1], BEFORE - 1)]);
    const lines = await w.lines();
    expect(lines).not.toContain("By runtime and model:");
    expect(lines.at(-1)).toBe(SUMMARY_CALL);
  });
});

/** A request with `context` cached tokens. */
const sized = (context: number, at = NOW - DAY) => request(at, [0, context, 1]);

let nextCompaction = 0;
/** The line Claude Code writes for a compaction. */
function compaction(preTokens: unknown, at = NOW - DAY, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "system",
    subtype: "compact_boundary",
    uuid: `c${++nextCompaction}`,
    timestamp: new Date(at).toISOString(),
    content: "Conversation compacted",
    compactMetadata: { trigger: "auto", preTokens, postTokens: 38_000 },
    ...over,
  };
}

describe("context and compaction", () => {
  const cells = async (w: Awaited<ReturnType<typeof world>>, role = "Manager") => contextCells(tokenCostLines(await w.read()), role);

  it("averages the requests' whole context, and gives the share above 200,000", async () => {
    const w = await world();
    const mixed = { message: { id: "x", usage: { input_tokens: 50_000, cache_creation_input_tokens: 100_000, cache_read_input_tokens: 150_000, output_tokens: 9 } } };
    const three = [sized(100_000), sized(200_000), request(NOW - DAY, [0, 0, 0], mixed)];
    await w.session(w.manager, "m", three);
    const expected = ["3 (0)", "200k (n/a)", "33% (n/a)", "0 (0)", "n/a (n/a)", "n/a (n/a)", "n/a (n/a)"];
    expect(await cells(w)).toEqual(expected);
    await w.session(w.manager, "m", [...three, sized(0)]);
    expect(await cells(w)).toEqual(expected);
    // The role table still counts it.
    expect(row(await w.read(), "Manager")?.now.requests).toBe(4);
  });

  it("gives the median context before a compaction and at the first request after it, each compaction once", async () => {
    const w = await world();
    const lines = [compaction(490_000), sized(0), sized(85_000), sized(300_000), compaction(510_000), sized(91_000)];
    await w.session(w.manager, "m", lines);
    expect((await cells(w)).slice(3)).toEqual(["2 (0)", "2 (n/a)", "500k (n/a)", "88k (n/a)"]);
    // A second transcript that repeats them started later.
    await w.session(w.manager, "copy", lines, { startedAt: FROM + 2 * HOUR });
    expect((await cells(w)).slice(3)).toEqual(["2 (0)", "2 (n/a)", "500k (n/a)", "88k (n/a)"]);
    await w.session(w.manager, "m", [...lines, compaction(500_000)]);
    expect((await cells(w)).slice(3)).toEqual(["3 (0)", "1 (n/a)", "500k (n/a)", "88k (n/a)"]);
  });

  it("does not take a request from before the compaction, written again after it, as the one that follows", async () => {
    const w = await world();
    const old = sized(400_000);
    await w.session(w.manager, "m", [old, compaction(410_000), old, sized(90_000)]);
    expect((await cells(w)).at(-1)).toBe("90k (n/a)");
  });

  it("divides the requests by the compactions", async () => {
    const w = await world();
    await w.session(w.manager, "m", Array.from({ length: 30 }, (_, i) => (i % 10 === 0 ? [compaction(400_000), sized(1000)] : [sized(1000)])).flat());
    expect((await cells(w)).slice(3, 5)).toEqual(["3 (0)", "10 (n/a)"]);
  });

  it("puts a compaction and the request after it in the period of the compaction", async () => {
    const w = await world();
    await w.session(w.manager, "m", [compaction(400_000, FROM - 1), sized(90_000, FROM + 1)]);
    expect(await cells(w)).toEqual(["1 (0)", "90k (n/a)", "0% (n/a)", "0 (1)", "n/a (0)", "n/a (400k)", "n/a (90k)"]);
  });

  it("counts a compaction without a usable size, and leaves the median to the others", async () => {
    const w = await world();
    const odd = [compaction(undefined), compaction("490000"), compaction(-5), compaction(0), compaction(1.5), compaction(1, NOW - DAY, { compactMetadata: null })];
    await w.session(w.manager, "m", [...odd, compaction(300_000)]);
    expect((await cells(w)).slice(3)).toEqual(["7 (0)", "0 (n/a)", "300k (n/a)", "n/a (n/a)"]);
    await w.session(w.manager, "m", odd);
    expect((await cells(w))[5]).toBe("n/a (n/a)");
  });

  it("does not count a compaction without an id or a time", async () => {
    const w = await world();
    const at = NOW - DAY;
    await w.session(w.manager, "m", [
      ...[undefined, "", 7].map((uuid) => compaction(300_000, at, { uuid })),
      ...[undefined, "soon"].map((timestamp) => compaction(300_000, at, { timestamp })),
      compaction(300_000, at, { type: "user" }),
      compaction(300_000, at, { subtype: "local_command" }),
      sized(5),
    ]);
    expect((await cells(w))[3]).toBe("0 (0)");
  });

  it("leaves out what a helper did", async () => {
    const w = await world();
    const cwd = w.worker("o/r/2");
    await w.session(cwd, "w", []);
    await w.helper(cwd, "w", "a", type("Explore"), [sized(300_000), compaction(400_000), sized(90_000)]);
    const none = ["0 (0)", "n/a (n/a)", "n/a (n/a)", "0 (0)", "n/a (n/a)", "n/a (n/a)", "n/a (n/a)"];
    for (const role of ["Manager", "Worker", "Triage"]) expect(await cells(w, role)).toEqual(none);
  });

  it("prints one unknown per cell for a role whose spend is unknown, and has its place and its line", async () => {
    const w = await world();
    await w.session(w.manager, "m", [sized(5)]);
    const transcripts = { ...claudeOnly(w.projectsDir), noUsage: ["fake"], unknownRoles: ["worker" as const], roleIds: { ...ROLE_IDS, worker: "fake" } };
    const lines = tokenCostLines((await readTokenCost({ transcripts, stateDir: w.stateDir, events: [], now: NOW, days: 7 })) as TokenCost);
    expect(contextCells(lines, "Worker")).toEqual(Array(7).fill("unknown"));
    const at = lines.indexOf(CONTEXT_TITLE);
    expect(at).toBeGreaterThan(lines.findIndex((l) => l.startsWith("Spend unknown, runtime fake")));
    expect(lines.slice(at + 7, at + 11)).toEqual(["", SUMMARY_CALL, "", "By runtime and model:"]);
  });

  it("shows the compactions of a role on Codex as unknown, only in the period it ran there", async () => {
    const w = await world();
    const config = parseConfig({ runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx" } } });
    const transcripts = transcriptSources(config, { KLYRO_STATE_DIR: w.stateDir, CLAUDE_CONFIG_DIR: dirname(w.projectsDir) }, "/home/owner");
    const cwd = w.worker("o/r/2");
    const id = "00000000-0000-4000-8000-000000000001";
    const codex = (kind: string, payload: object) => ({ type: kind, timestamp: new Date(NOW - DAY).toISOString(), payload });
    await put(
      join(codexHomeDir(w.stateDir), "sessions", "2026", "12", "09", `rollout-2026-12-09T12-00-00-${id}.jsonl`),
      [
        codex("session_meta", { id, session_id: id, cwd }),
        codex("token_usage_record", { thread_id: id, response_id: "x1", model: "claude-opus-5-6", usage: { input_tokens: 250_000, cached_input_tokens: 240_000, cache_write_input_tokens: 0, output_tokens: 5 } }),
      ],
      NOW,
    );
    const lines = async () => tokenCostLines((await readTokenCost({ transcripts, stateDir: w.stateDir, events: [], now: NOW, days: 7 })) as TokenCost);
    const unknown = Array(4).fill("unknown");
    expect(contextCells(await lines(), "Worker")).toEqual(["1 (0)", "250k (n/a)", "100% (n/a)", "unknown (0)", ...Array(3).fill("unknown (n/a)")]);
    // Another source's model has no weights, whatever its name.
    expect((await lines()).find((l) => l.startsWith("| Worker | cx | claude-opus-5-6 |"))).toMatch(/ \| unknown \| unknown \| unknown \| 0 \|$/);
    await w.session(cwd, "w", [compaction(400_000), sized(150_000), compaction(300_000, FROM - 2), sized(80_000, FROM - 1)]);
    expect(contextCells(await lines(), "Worker")).toEqual(["2 (1)", "200k (80k)", "50% (0%)", ...["1", "1", "300k", "80k"].map((v, i) => `${unknown[i]} (${v})`)]);
  });

  it("prints what each source that reports compactions says about their spend, once", async () => {
    const w = await world();
    const only = claudeOnly(w.projectsDir);
    const empty = join(await tempDir(), "projects");
    await mkdir(empty);
    const [claude] = only.sources;
    const [other] = claudeOnly(empty).sources;
    if (claude === undefined || other === undefined) return expect.fail("no source");
    const notes = async (...sources: (typeof claude)[]) => {
      const lines = tokenCostLines((await readTokenCost({ transcripts: { ...only, sources }, stateDir: w.stateDir, events: [], now: NOW, days: 7 })) as TokenCost);
      return lines.slice(lines.indexOf(CONTEXT_TITLE) + 7).filter((l) => l !== "");
    };
    const { reportsCompactions: _flag, ...without } = other;
    expect(await notes(claude, other)).toEqual([SUMMARY_CALL]);
    expect(await notes(claude, { ...other, compactionNote: "Another note." })).toEqual([SUMMARY_CALL, "Another note."]);
    expect(await notes(without)).toEqual([]);
  });

  it("repeats no text of a compaction's line", async () => {
    const w = await world();
    const marker = "MARKER-TEXT";
    await w.session(w.manager, "m", [
      compaction(300_000, NOW - DAY, { uuid: marker, content: marker, requestId: marker, compactMetadata: { trigger: marker, preTokens: 300_000, userContext: marker, [marker]: marker } }),
      sized(5),
    ]);
    const text = tokenCostLines(await w.read()).join("\n");
    expect(text).toContain("300k");
    expect(text).not.toContain(marker);
  });

  it("is the same in the scorecard and in klyro stats --cost", async () => {
    const w = await world();
    await w.session(w.manager, "m", [sized(300_000), compaction(400_000), sized(90_000)]);
    const table = (text: string) => text.slice(text.indexOf(CONTEXT_TITLE), text.indexOf(SUMMARY_CALL));
    const files = async () => (await readdir(w.stateDir, { recursive: true })).sort();
    const paths = { ...(await tempPaths()), stateDir: w.stateDir };
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC" }));
    const cli = async (...args: string[]) => {
      let out = "";
      await buildProgram({
        env: { CLAUDE_CONFIG_DIR: dirname(w.projectsDir) },
        paths,
        clock: new FakeClock(),
        run: fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run,
        out: (t) => void (out += t),
        fail: () => {},
        interactive: async () => 0,
      })
        .exitOverride()
        .parseAsync(["node", "klyro", ...args]);
      return out;
    };
    const before = await files();
    const stats = table(await cli("stats", "--cost", "--days", "7"));
    expect(await files()).toEqual(before);
    expect(stats).toContain("| Manager | 2 (0) | 195k (n/a) | 50% (n/a) | 1 (0) | 2 (n/a) | 400k (n/a) | 90k (n/a) |");
    expect(table(await cli("scorecard"))).toBe(stats);
  });
});

describe("weighted spend", () => {
  /** 1,000 uncached, 1,000 written for 5 minutes, 1,000 for 1 hour, 100,000 cached and 1,000 output. */
  const spend = (model: string, at = NOW - DAY) =>
    request(at, [0, 0, 0], {
      message: {
        model,
        usage: { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 1000 }, cache_read_input_tokens: 100_000, output_tokens: 1000 },
      },
    });
  /** The three cells of the manager's row for `model`. */
  const cells = (cost: TokenCost, model: string) =>
    tokenCostLines(cost)
      .find((l) => l.startsWith("| Manager | ") && l.split(" | ")[2] === model)
      ?.split(" | ")
      .slice(8, 11);

  it("weighs a model's tokens by its own ratios", async () => {
    const w = await world();
    await w.session(w.manager, "m", ["claude-opus-5-6", "claude-opus-5", "claude-opus-5-6-20261101"].map((model) => spend(model)));
    const cost = await w.read();
    expect(cost.byRuntime.map((r) => [r.model, r.weighted?.now.total])).toEqual([["claude-opus-5", 19_250], ["claude-opus-5-6", 14_250], ["claude-opus-5-6-20261101", 14_250]]);
    expect(cells(cost, "claude-opus-5-6")).toEqual(["14k (0)", "35% (n/a)", "n/a (n/a)"]);
    expect(cells(cost, "claude-opus-5")).toEqual(["19k (0)", "52% (n/a)", "n/a (n/a)"]);
    // Cache writes for 1 hour are still part of the new input.
    expect(row(cost, "Manager")?.now).toEqual({ requests: 3, newInput: 9000, cachedInput: 300_000, output: 3000 });
  });

  it("divides by the tickets merged in the same period, and names both numbers", async () => {
    const w = await world();
    await w.session(w.manager, "m", [spend("claude-opus-5-6"), spend("claude-opus-5-6", FROM - DAY)]);
    const merged = [event("merged", "o/r#2", NOW - 1), event("merged", "o/r#3", NOW - 1), event("merged", "o/r#4", FROM - 1)];
    const cost = await w.read(merged);
    expect(cells(cost, "claude-opus-5-6")).toEqual(["14k (14k)", "35% (35%)", "7125 (14k)"]);
    expect(tokenCostLines(cost)).toContain("Merged tickets: 2 (before: 1).");
    expect(cells(await w.read(merged.slice(2)), "claude-opus-5-6")?.[2]).toBe("n/a (14k)");
  });

  it("shows 0 and n/a for a period without spend", async () => {
    const w = await world();
    await w.session(w.manager, "m", [spend("claude-opus-5-6", FROM - DAY), compaction(300_000, FROM - DAY)]);
    const cost = await w.read([event("merged", "o/r#2", FROM - 1)]);
    expect(cells(cost, "claude-opus-5-6")).toEqual(["0 (14k)", "n/a (35%)", "n/a (14k)"]);
    expect(tokenCostLines(cost).join("\n")).not.toMatch(/NaN|Infinity/);
  });

  it("weighs a listed model whose session's runtime is unknown", async () => {
    const w = await world();
    await w.session(w.manager, "m", [spend("claude-opus-5-6")]);
    const only = claudeOnly(w.projectsDir);
    const transcripts = { ...only, runtimeIds: { [only.sources[0]?.location ?? ""]: ["claude-code", "second"] } };
    const cost = (await readTokenCost({ transcripts, stateDir: w.stateDir, events: [], now: NOW, days: 7 })) as TokenCost;
    expect(cost.byRuntime[0]?.runtime).toBe("unknown");
    expect(cells(cost, "claude-opus-5-6")?.[0]).toBe("14k (0)");
  });

  it("names the price list of each source that has weights, once", async () => {
    const w = await world();
    await w.session(w.manager, "m", [spend("claude-opus-5-6")]);
    const only = claudeOnly(w.projectsDir);
    const empty = join(await tempDir(), "projects");
    await mkdir(empty);
    const [claude] = only.sources;
    const [other] = claudeOnly(empty).sources;
    if (claude === undefined || other === undefined) return expect.fail("no source");
    const { tokenWeights: _none, ...bare } = other;
    const lists = async (...more: (typeof claude)[]) => {
      const transcripts = { ...only, sources: [claude, ...more] };
      const cost = (await readTokenCost({ transcripts, stateDir: w.stateDir, events: [], now: NOW, days: 7 })) as TokenCost;
      return tokenCostLines(cost).filter((l) => l.startsWith("Weighted: ")).map((l) => /ratios of (.*)\. Not a price\.$/.exec(l)?.[1]);
    };
    const anthropic = "Anthropic's price list of 28 December 2026";
    expect(await lists(other, bare)).toEqual([anthropic]);
    expect(await lists({ ...other, tokenWeights: { priceList: "another list", of: () => undefined } })).toEqual([anthropic, "another list"]);
  });

  it("guesses no ratio from a similar name", async () => {
    const w = await world();
    const others = ["claude-opus-5-7", "claude-opus-5-60", "claude-opus-5-6-2026", "gpt-x"];
    await w.session(w.manager, "m", others.map((model) => spend(model)));
    const cost = await w.read();
    for (const model of others) expect(cells(cost, model), model).toEqual(["unknown", "unknown", "unknown"]);
  });
});
