import { execFileSync } from "node:child_process";
import { mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { createWebViews } from "../src/context.js";
import type { Inbox } from "../src/decisions/inbox.js";
import { helperRunsFile } from "../src/helper-runs.js";
import type { KlyroPaths } from "../src/paths.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { readLaunchedWith } from "../src/sessions/launched-with.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { launchRecordFile } from "../src/sessions/service.js";
import { sessionsSchema } from "../src/web/schemas.js";
import { helpersText, launchedText } from "../src/web/shared.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

/** What a session started with, on the page's list and in `klyro session list` (klyro-sh/klyro#997). */

const HOUR = 60 * 60_000;
const NOW = new FakeClock().now();
const STARTED = NOW - 30 * HOUR;
const W = "klyro-worker-o-r-2";
const M = "klyro-manager-o-r-1";
/** Stands in a record's variables, folder, settings path and system prompt: it must never leave the record. */
const MARKER = "marker-text";
const CONFIG = { runtimes: { cx: { kind: "codex" } } };
const config = parseConfig(CONFIG);

let paths: KlyroPaths;
beforeEach(async () => {
  paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await mkdir(paths.stateDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify(CONFIG));
});

interface Start {
  readonly model?: string | null;
  readonly effort?: string | null;
}
function argv(id: string, { model = null, effort = null }: Start = {}): string[] {
  const input = { name: W, model, effort, settingsFile: `/${MARKER}/settings.json`, pluginDir: null, appendSystemPrompt: `${MARKER} prompt`, confined: false };
  return resolveRuntime(config, id).launchArgs(input);
}
const record = (over: Record<string, unknown> = {}) => ({
  version: 1,
  argv: argv("claude-code"),
  env: { SOME_VARIABLE: MARKER },
  cwd: `/${MARKER}`,
  sandbox: true,
  settingsSha256: "a".repeat(64),
  ...over,
});
const claude = (start: Start) => record({ argv: argv("claude-code", start) });

const file = (session = W) => launchRecordFile(paths.stateDir, session);
async function put(value: unknown, session = W): Promise<void> {
  await mkdir(dirname(file(session)), { recursive: true });
  await writeFile(file(session), typeof value === "string" ? value : JSON.stringify(value));
}
const read = (session = W) => readLaunchedWith(paths.stateDir, session, (id) => resolveRuntime(config, id));

describe("readLaunchedWith", () => {
  it.each<[string, unknown, unknown]>([
    ["Claude Code with a model and an effort", record({ runtime: "claude-code", argv: argv("claude-code", { model: "opus", effort: "high" }) }), { runtime: "claude-code", model: "opus", effort: "high" }],
    ["a record that names no runtime", claude({ model: "opus", effort: "high" }), { runtime: "claude-code", model: "opus", effort: "high" }],
    ["a start that named neither", claude({}), { runtime: "claude-code", model: null, effort: null }],
    ["Codex", record({ runtime: "cx", argv: argv("cx", { model: "gpt-6.3", effort: "high" }) }), { runtime: "cx", model: "gpt-6.3", effort: "high" }],
    ["a model of 100 characters", claude({ model: "m".repeat(100) }), { runtime: "claude-code", model: "m".repeat(100), effort: null }],
  ])("gives the three values of %s", async (_, value, expected) => {
    await put(value);
    expect(await read()).toEqual(expected);
  });

  it.each<[string, unknown, string]>([
    ["is no longer configured", record({ runtime: "gone" }), "gone"],
    ["has the name of a built-in property", record({ runtime: "constructor" }), "constructor"],
    ["did not build the command line", record({ argv: ["claude", "--unknown", "x"] }), "claude-code"],
    ["is another kind than the command line", record({ runtime: "cx" }), "cx"],
    ["got a model of 101 characters", claude({ model: "m".repeat(101) }), "claude-code"],
    ["got a model with an escape character", claude({ model: "a\u001b[2Jb" }), "claude-code"],
    ["got a model with U+202E", claude({ model: "a\u202eb" }), "claude-code"],
    ["got a blank model", claude({ model: " " }), "claude-code"],
    ["got a good model and an effort of 101 characters", claude({ model: "opus", effort: "e".repeat(101) }), "claude-code"],
    ["got a good model and an effort with an escape character", claude({ model: "opus", effort: "hi\u001bgh" }), "claude-code"],
    ["got a good model and an effort with U+202E", claude({ model: "opus", effort: "hi\u202egh" }), "claude-code"],
  ])("gives the runtime alone when it %s", async (_, value, runtime) => {
    await put(value);
    expect(await read()).toEqual({ runtime });
  });

  it.each<[string, () => Promise<unknown>]>([
    ["is missing", async () => {}],
    ["is a folder", () => mkdir(file(), { recursive: true })],
    ["is a FIFO", async () => {
      await mkdir(dirname(file()), { recursive: true });
      execFileSync("mkfifo", [file()]);
    }],
    ["is a link to a good record", async () => {
      await put(record(), "other");
      await mkdir(dirname(file()), { recursive: true });
      await symlink(file("other"), file());
    }],
    ["is in a folder that is a link", async () => {
      await put(record(), "other");
      await symlink(dirname(file("other")), dirname(file()));
    }],
    ["is over 256 KiB", () => put(record({ cwd: `/${"x".repeat(256 * 1024)}` }))],
    ["is not JSON", () => put("{")],
    ["has an unknown field", () => put(record({ extra: 1 }))],
    ["names a runtime that is no id", () => put(record({ runtime: "Not An Id" }))],
  ])("gives nothing when the record %s", async (_, make) => {
    await make();
    expect(await read()).toBeUndefined();
  });

  it("reads a record just under the limit, and nothing for a name that is no session's", async () => {
    const small = JSON.stringify(record());
    await put(small + " ".repeat(256 * 1024 - small.length));
    expect(await read()).toEqual({ runtime: "claude-code", model: null, effort: null });
    expect(await read(`../sessions/${W}`)).toBeUndefined();
  });

  it("follows no link in place of the sessions folder", async () => {
    await put(record());
    await rename(join(paths.stateDir, "sessions"), join(paths.stateDir, "elsewhere"));
    await symlink(join(paths.stateDir, "elsewhere"), join(paths.stateDir, "sessions"));
    expect(await read()).toBeUndefined();
  });
});

describe("launchedText", () => {
  it.each([
    [{ runtime: "codex", model: "gpt-6.3", effort: "high" }, "codex, gpt-6.3, high effort"],
    [{ runtime: "codex", model: "gpt-6.3", effort: null }, "codex, gpt-6.3"],
    [{ runtime: "codex", model: null, effort: null }, "codex, default model"],
    [{ runtime: "codex", model: null, effort: "high" }, "codex, default model, high effort"],
    [{ runtime: "codex" }, "codex"],
  ])("says %j", (launched, words) => {
    expect(launchedText(launched)).toBe(words);
  });
});

describe("helpersText", () => {
  it("names each helper with its runtime and how often it ran", () => {
    const helpers = [{ helper: "klyro-brief-reviewer", runtime: "codex", runs: 3 }, { helper: "klyro-premise-checker", runtime: "claude-code", runs: 1 }];
    expect(helpersText(helpers)).toBe("Helpers: klyro-brief-reviewer on codex (3), klyro-premise-checker on claude-code (1)");
  });
});

/** Two sessions tmux runs, a worker and a manager, both started at STARTED. */
async function twoSessions(): Promise<void> {
  const registry = new SessionRegistry(join(paths.stateDir, "sessions.json"));
  const startedAt = new Date(STARTED).toISOString();
  await registry.put({ name: M, role: "manager", ref: "o/r#1", cwd: "/m", startedAt });
  await registry.put({ name: W, role: "worker", ref: "o/r#2", cwd: "/w", startedAt });
}
const tmux = () =>
  fakeRunner((program, args) => (program === "tmux" ? { stdout: args.includes("list-panes") ? [W, M].map((name) => `${name}|0||${STARTED / 1000}\n`).join("") : "" } : undefined)).run;
const deps = () => ({ env: {}, paths, clock: new FakeClock(), run: tmux() });

describe("GET /sessions", () => {
  // The inbox is only asked by views these tests do not read.
  const views = () => createWebViews(deps(), {} as Inbox);
  const rows = async () => {
    const answer = await views().sessionRows();
    expect(answer.error).toBeUndefined();
    sessionsSchema.parse({ sessions: answer.rows });
    return Object.fromEntries(answer.rows.map((row) => [row.name, row]));
  };
  const run = (over: Record<string, unknown> = {}) => ({ at: NOW - HOUR, ms: 1, session: W, role: "worker", ref: "o/r#2", helper: "klyro-code-reviewer", runtime: "cx", result: "ok", ...over });
  const putRuns = (...runs: object[]) => writeFile(helperRunsFile(paths.stateDir), runs.map((r) => `${JSON.stringify(r)}\n`).join(""));

  beforeEach(twoSessions);

  it("says what a session started with and which helpers it ran, and neither for one it knows nothing of", async () => {
    await put(claude({ model: "opus", effort: "high" }));
    await putRuns(
      run(),
      run({ result: "failed", at: STARTED }),
      run({ result: "stopped" }),
      run({ runtime: "claude-code", helper: "klyro-brief-reviewer" }),
      run({ result: "refused" }),
      run({ at: STARTED - 1 }),
      run({ session: "klyro-worker-o-r-9" }),
    );
    const { [W]: worker, [M]: manager } = await rows();
    expect(worker).toMatchObject({
      launchedWith: { runtime: "claude-code", model: "opus", effort: "high" },
      helpers: [
        { helper: "klyro-brief-reviewer", runtime: "claude-code", runs: 1 },
        { helper: "klyro-code-reviewer", runtime: "cx", runs: 3 },
      ],
    });
    expect(manager).toBeDefined();
    expect(manager).not.toHaveProperty("launchedWith");
    expect(manager).not.toHaveProperty("helpers");
  });

  it("gives no helpers for a session whose only runs do not count", async () => {
    await putRuns(run({ result: "refused" }), run({ at: STARTED - 1 }));
    expect((await rows())[W]).not.toHaveProperty("helpers");
  });

  it.each([
    ["a folder", () => mkdir(helperRunsFile(paths.stateDir))],
    ["a link", async () => {
      await putRuns(run());
      await rename(helperRunsFile(paths.stateDir), join(paths.stateDir, "real.jsonl"));
      await symlink(join(paths.stateDir, "real.jsonl"), helperRunsFile(paths.stateDir));
    }],
  ])("lists the sessions without helpers when helper-runs.jsonl is %s", async (_, make) => {
    await put(claude({ model: "opus" }));
    await make();
    const { [W]: worker } = await rows();
    expect(worker).toHaveProperty("launchedWith");
    expect(worker).not.toHaveProperty("helpers");
  });

  it("gives the runtime alone while the config cannot be read", async () => {
    await put(claude({ model: "opus" }));
    const kept = views();
    // The session service keeps the config it was built with; the list reads the config again.
    expect((await kept.sessionRows()).rows.find((row) => row.name === W)?.launchedWith).toHaveProperty("model", "opus");
    await writeFile(paths.configFile, "{");
    expect((await kept.sessionRows()).rows.find((row) => row.name === W)?.launchedWith).toEqual({ runtime: "claude-code" });
  });

  it.each([
    ["a good record", claude({ model: "opus" })],
    ["a record with an unknown field", record({ extra: MARKER })],
    ["a command line that does not parse", record({ argv: ["claude", `--${MARKER}`, MARKER] })],
  ])("lets nothing else out of %s", async (_, value) => {
    await put(value);
    expect(JSON.stringify(await read()) ?? "").not.toContain(MARKER);
    expect(JSON.stringify(await rows())).not.toContain(MARKER);
    expect(await list()).not.toContain(MARKER);
    expect(await list("--json")).not.toContain(MARKER);
  });
});

async function list(...args: string[]): Promise<string> {
  let out = "";
  await buildProgram({ ...deps(), out: (text) => (out += text), fail: () => {}, interactive: async () => 0 })
    .exitOverride()
    .parseAsync(["node", "klyro", "session", "list", ...args]);
  return out;
}

describe("klyro session list", () => {
  beforeEach(twoSessions);

  it("ends the line with the folder with what the session started with, and leaves the others as they are", async () => {
    await put(record({ runtime: "cx", argv: argv("cx", { model: "gpt-6.3", effort: "high" }) }));
    const lines = (await list()).split("\n");
    expect(lines).toContain("  /w  cx, gpt-6.3, high effort");
    expect(lines).toContain("  /m");
  });

  it("gives launchedWith with --json, only where it is known", async () => {
    await put(claude({ effort: "low" }));
    const listed = JSON.parse(await list("--json")) as Array<{ record: { name: string } }>;
    const of = (name: string) => listed.find((view) => view.record.name === name);
    expect(of(W)).toHaveProperty("launchedWith", { runtime: "claude-code", model: null, effort: "low" });
    expect(of(M)).toBeDefined();
    expect(of(M)).not.toHaveProperty("launchedWith");
    await rm(file());
    expect(await list("--json")).not.toContain("launchedWith");
  });
});
