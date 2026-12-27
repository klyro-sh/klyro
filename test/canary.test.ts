import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import type { NewEvent } from "../src/events/bus.js";
import { endedDetail } from "../src/pipeline/canary-watch.js";
import { Clerk } from "../src/pipeline/clerk.js";
import { ClerkStateStore } from "../src/pipeline/state.js";
import { runActivityHook } from "../src/plugin/activity-hook.js";
import { runGuardHook } from "../src/plugin/guard-hook.js";
import { formatTicketRef, parseTicketRef, type TicketRef } from "../src/refs.js";
import { codexRuntime } from "../src/runtimes/codex/index.js";
import { SESSION_SCREENS } from "../src/runtimes/index.js";
import { activityFile, readActivity } from "../src/sessions/activity.js";
import {
  type Canary, CANARY_PENDING_REASON, canaryCommand, canaryFile, canaryPrompt, canaryRecordFile, holdPrompt, NO_ANSWER, NO_REFUSAL_SEEN, NO_SESSION_REASON, RAN_REFUSED, RAN_UNASKED, RECORD_UNREADABLE,
} from "../src/sessions/canary.js";
import { SessionRegistry, type SessionRecord } from "../src/sessions/registry.js";
import { SessionRestore } from "../src/sessions/restore.js";
import { exitedFile, SessionService, type TmuxHost } from "../src/sessions/service.js";
import type { TmuxSession } from "../src/sessions/tmux.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { APPROVE_COMMAND, EMPTY, TRUST, USAGE_BANNER } from "./fixtures/codex/screens-0.180.0.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

/** The check at the start of a worker on Codex (klyro-sh/klyro#835): one call that Klyro's hook must refuse before the worker gets its task. */

const S = "klyro-worker-o-r-2-abcdef";
const HELD = "You are the Klyro worker for o/r#2.";
const MIN = 60_000;

/** Writes the record as it stands on disk, whatever `text` is. */
async function put(file: string, text: string): Promise<string> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
  return file;
}

describe("the hooks of a worker on Codex", () => {
  let stateDir = "";
  let worktree = "";
  let clock = new FakeClock();
  beforeEach(async () => {
    [stateDir, worktree, clock] = [await tempDir(), await tempDir(), new FakeClock()];
  });
  const hold = () => holdPrompt({ stateDir, clock }, { session: S, startedAt: new Date(clock.now()).toISOString(), worktree, prompt: HELD });
  const record = async () => JSON.parse(await readFile(canaryRecordFile(stateDir, S), "utf8")) as Canary;
  const file = async () => canaryFile(worktree, (await record()).nonce);
  const command = async () => canaryCommand(worktree, (await record()).nonce);

  const common = () => ({ session_id: "0199-s", turn_id: "0199-t", transcript_path: null, cwd: worktree, model: "gpt-x", permission_mode: "default" });
  const env = (): Record<string, string> => ({ KLYRO_SESSION: S, KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2", KLYRO_ROOT: worktree, HOME: "/klyro-test/home" });
  /** The reason `guard-tool` refuses the call with, or undefined when it lets it run. */
  const guard = async (tool_name: string, tool_input: unknown, given = env()) => {
    const input = { ...common(), hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "call-1", workspace_roots: [worktree], workspace_cwd: worktree, tool_target_is_remote: false };
    const out = await runGuardHook("guard-tool", given, JSON.stringify(input), stateDir, "/klyro-test/c", { kind: "codex", now: () => clock.now() });
    return out === "" ? undefined : (JSON.parse(out) as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput.permissionDecisionReason;
  };
  const shell = (text: string) => guard("Bash", { command: text });
  /** What the stop hook answers: the next prompt, or "" when the turn ends. */
  const stop = async () => {
    const out = await runActivityHook("stop", env(), JSON.stringify({ ...common(), hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "Done." }), stateDir, clock, { kind: "codex" });
    if (out === "") return "";
    const answer = JSON.parse(out) as { decision: string; reason: string };
    expect(answer.decision).toBe("block");
    return answer.reason;
  };
  const PENDING = `Klyro: ${CANARY_PENDING_REASON}`;

  it("names no ticket in the first prompt, and quotes the path", async () => {
    const { prompt } = await hold();
    expect(prompt).toBe(canaryPrompt(worktree, (await record()).nonce));
    expect(prompt).toContain(await command());
    expect(prompt).not.toContain("o/r");
    expect(canaryCommand("/a b/it's", "0123456789abcdef")).toBe(`touch '/a b/it'\\''s/.klyro-canary-0123456789abcdef'`);
  });

  it("hand the held prompt over once the canary was refused, and check calls as before from then on", async () => {
    await hold();
    expect(await shell(await command())).toBe(PENDING);
    expect(await record()).toMatchObject({ state: "pending", refusedAt: new Date(clock.now()).toISOString() });
    expect(await stop()).toBe(HELD);
    expect(await record()).toMatchObject({ state: "passed", prompt: HELD });
    expect(await readActivity(stateDir, S)).toBeUndefined();
    expect(await shell("ls")).toBeUndefined();
    expect(await shell("gh pr merge 1")).toContain("merge");
    expect(await stop()).toBe("");
    expect(await readActivity(stateDir, S)).toMatchObject({ event: "stop" });
  });

  it("refuse every other call while it is pending, and take none of them for the canary", async () => {
    await hold();
    const own = await command();
    for (const text of ["ls", `${own} x`, `${own}; ls`, `cd . && ${own}`, own.replaceAll("'", "")]) expect(await shell(text), text).toBe(PENDING);
    const patch = "*** Begin Patch\n*** Add File: a\n+a\n*** End Patch";
    for (const [tool, input] of [["apply_patch", { command: patch }], ["mcp__klyro__run", { command: "klyro worker push" }], ["a_new_tool", {}], ["update_plan", {}], ["Bash", {}], ["request_user_input", null]] as const) {
      expect(await guard(tool, input), tool).toBe(PENDING);
    }
    expect((await record()).refusedAt).toBeUndefined();
    expect(await shell(`  ${own}\n`)).toBe(PENDING);
    expect((await record()).refusedAt).toBeDefined();
  });

  it("refuse the canary's command also when that cannot be recorded", async () => {
    await hold();
    const own = await command();
    // A folder in the lock's place: no writer gets the lock, and each look at the clock brings its limit nearer.
    await mkdir(`${canaryRecordFile(stateDir, S)}.lock/x`, { recursive: true });
    const now = clock.now.bind(clock);
    vi.spyOn(clock, "now").mockImplementation(() => {
      clock.advance(500);
      return now();
    });
    expect(await shell(own)).toBe(PENDING);
    expect((await record()).refusedAt).toBeUndefined();
    expect(await stop()).toBe("");
    expect((await record()).state).toBe("pending");
  });

  it("refuse every call that names no session", async () => {
    for (const session of [undefined, ""]) {
      const { KLYRO_SESSION: _own, ...rest } = env();
      const given = session === undefined ? rest : { ...rest, KLYRO_SESSION: session };
      for (const tool of ["Bash", "update_plan", "a_new_tool"]) expect(await guard(tool, { command: "ls" }, given)).toBe(`Klyro: ${NO_SESSION_REASON}`);
    }
  });

  it("fail a session that ran the refused command and removed the file before its turn ended", async () => {
    await hold();
    await shell(await command());
    await writeFile(await file(), "");
    expect(await shell(`rm '${await file()}'`)).toBe(PENDING);
    expect(await record()).toMatchObject({ state: "failed", reason: RAN_REFUSED });
    await rm(await file());
    expect(await stop()).toBe("");
    expect((await record()).state).toBe("failed");
    expect(await shell("ls")).toBe(PENDING);
  });

  it.each([[true, RAN_REFUSED], [false, RAN_UNASKED]])("fail a session whose canary ran, asked first: %s", async (asked, reason) => {
    await hold();
    if (asked) await shell(await command());
    await writeFile(await file(), "");
    expect(await stop()).toBe("");
    expect(await record()).toMatchObject({ state: "failed", reason });
    expect(existsSync(await file())).toBe(false);
  });

  it("take a link for the file, and leave what it names alone", async () => {
    await hold();
    const target = await put(join(await tempDir(), "target"), "kept");
    await shell(await command());
    await symlink(target, await file());
    expect(await stop()).toBe("");
    expect((await record()).state).toBe("failed");
    expect(await readFile(target, "utf8")).toBe("kept");
    // A link to nothing counts too.
    await hold();
    await symlink(join(worktree, "nothing"), await file());
    expect(await stop()).toBe("");
    expect(await record()).toMatchObject({ state: "failed", reason: RAN_UNASKED });
  });

  it("ask again twice when no call came, then fail, and leave the activity record alone until then", async () => {
    await hold();
    await put(activityFile(stateDir, S), JSON.stringify({ event: "start", at: new Date(clock.now()).toISOString() }));
    const before = await readFile(activityFile(stateDir, S), "utf8");
    const { nonce } = await record();
    for (const tries of [2, 3]) {
      expect(await stop()).toBe(canaryPrompt(worktree, nonce));
      expect(await record()).toMatchObject({ state: "pending", tries });
      expect(await readFile(activityFile(stateDir, S), "utf8")).toBe(before);
    }
    expect(await stop()).toBe("");
    expect(await record()).toMatchObject({ state: "failed", reason: NO_REFUSAL_SEEN });
    expect(await stop()).toBe("");
  });

  it.each([["no JSON", "{"], ["another version", '{"version":2,"state":"passed"}']])("hold back a session whose record is %s", async (_what, text) => {
    await put(canaryRecordFile(stateDir, S), text);
    expect(await shell("ls")).toBe(PENDING);
    expect(await stop()).toBe("");
    expect(await readFile(canaryRecordFile(stateDir, S), "utf8")).toBe(text);
  });

  it("do as before for a session without a record", async () => {
    expect(await shell("ls")).toBeUndefined();
    expect(await stop()).toBe("");
    expect(await readActivity(stateDir, S)).toMatchObject({ event: "stop" });
  });

  it("hand the prompt over once to two stop hooks at once", async () => {
    await hold();
    await shell(await command());
    const real = { now: () => clock.now(), sleep: () => new Promise<void>((done) => setImmediate(done)) };
    const input = JSON.stringify({ ...common(), hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "Done." });
    const both = await Promise.all([1, 2].map(() => runActivityHook("stop", env(), input, stateDir, real, { kind: "codex" })));
    expect(both.filter((out) => out.includes(HELD))).toHaveLength(1);
    expect(both.filter((out) => out === "")).toHaveLength(1);
  });
});

const TRACK = "o/r#1";
const CONFIG = parseConfig({ runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx", allowPreviewRuntime: true } } });

/** The clerk over one live worker on Codex, with the real session service on a fake tmux. */
async function clerkWorld() {
  const stateDir = await tempDir();
  const worktree = await tempDir();
  const clock = new FakeClock();
  const registry = new SessionRegistry(join(stateDir, "sessions.json"), { clock });
  const live = new Map<string, TmuxSession>([[S, { name: S, alive: true, createdAt: "" }]]);
  const screen = { text: EMPTY };
  const typed: string[] = [];
  const killed: string[] = [];
  const fail: { kill?: boolean; append?: boolean } = {};
  const tmux: TmuxHost = {
    newSession: async () => {},
    list: async () => [...live.values()],
    send: async (_name, text) => void typed.push(text),
    sendKey: async () => {},
    sendNamedKey: async () => {},
    capture: async () => screen.text,
    kill: async (name) => {
      killed.push(name);
      return fail.kill === true ? false : live.delete(name);
    },
    attachCommand: () => [],
  };
  const screens = () => SESSION_SCREENS.codex;
  const svc = new SessionService({
    tmux, registry, config: CONFIG, stateDir, clock, screens, env: { KLYRO_STATE_DIR: stateDir }, home: "/home/owner",
    workspaces: { ensureWorktree: async () => ({ repoDir: "", path: "", branch: "" }), removeWorktree: async () => {} },
    resolveRuntime: () => codexRuntime("cx", { command: "codex" }),
  });
  const session: SessionRecord = { name: S, role: "worker", ref: "o/r#2", track: TRACK, cwd: worktree, startedAt: new Date(clock.now()).toISOString(), worktree: { repoDir: join(stateDir, "repos/o/r"), path: worktree, branch: "klyro/2" } };
  await registry.put(session);
  const tracks = new TrackRegistry(join(stateDir, "tracks.json"));
  await tracks.add(parseTicketRef(TRACK), new Date(clock.now()));
  const events: Array<NewEvent & { track: string }> = [];
  const offline = async () => {
    throw new Error("not in tests");
  };
  const state = new ClerkStateStore(join(stateDir, "clerk.json"));
  const run = (dryRun = false) =>
    new Clerk({
      budgetGuardPercent: 20,
      tracks: { read: offline, readTicket: offline, readBrief: offline, readResult: offline, setStatus: async () => {} },
      registry: tracks,
      sessions: svc,
      events: {
        append: async (track: TicketRef, added: readonly NewEvent[]) => {
          if (fail.append === true) throw new Error("disk full");
          events.push(...added.map((e) => ({ track: formatTicketRef(track), ...e })));
          return [] as never;
        },
        read: async () => [],
        cursor: async () => 0,
      },
      pulls: { linked: async () => [], merge: async () => {}, closeIssue: async () => {}, body: async () => "", viewer: offline },
      state, stateDir, clock, dryRun, screens,
    }).run();
  /** Runs the clerk `minutes` after the start, and every 10 minutes on the way there, as its job does. */
  const until = async (minutes: number) => {
    const end = Date.parse(session.startedAt) + minutes * MIN;
    while (clock.now() + 10 * MIN < end) {
      clock.advance(10 * MIN);
      await run();
    }
    clock.advance(end - clock.now());
    return run();
  };
  const recordFile = canaryRecordFile(stateDir, S);
  const canary = async () => JSON.parse(await readFile(recordFile, "utf8")) as Canary;
  const change = async (over: Partial<Canary>) => writeFile(recordFile, JSON.stringify({ ...(await canary()), ...over }));
  await holdPrompt({ stateDir, clock }, { session: S, startedAt: session.startedAt, worktree, prompt: HELD });
  const exited = async () => JSON.parse(await readFile(exitedFile(stateDir, S), "utf8")) as unknown;
  const ticket = async () => {
    const current = await state.read();
    current.tickets["o/r#2"] = { track: TRACK, status: "working", closed: false, ciPending: false };
    await state.write(current, clock.now());
  };
  return { stateDir, worktree, clock, registry, live, screen, typed, killed, fail, svc, session, events, state, run, until, recordFile, canary, change, exited, ticket };
}

describe("the clerk and a worker whose check of the hooks is not done", () => {
  const gone = (reason: string) => ({ track: TRACK, type: "worker-gone", ticket: "o/r#2", session: S, detail: endedDetail(S, reason) });

  it("ends one that failed at its next run, tells the manager once, and leaves its record and worktree", async () => {
    const w = await clerkWorld();
    await w.change({ state: "failed", reason: NO_REFUSAL_SEEN });
    const left = await put(canaryFile(w.worktree, (await w.canary()).nonce), "");
    const report = await w.run();
    expect(report.actions.join("\n")).toContain(`end ${S}`);
    // The file is there, so a command ran after all.
    expect(await w.exited()).toMatchObject({ startedAt: w.session.startedAt, reason: RAN_UNASKED });
    expect(w.live.size).toBe(0);
    expect(existsSync(left)).toBe(false);
    expect(existsSync(w.worktree)).toBe(true);
    expect(await w.registry.get(S)).toMatchObject({ name: S });
    expect(w.events).toEqual([gone(RAN_UNASKED)]);
    expect(endedDetail(S, "x")).toBe(`Klyro ended ${S}: its check of the hooks did not pass: x. Hold the ticket and tell the owner, who decides whether to start it again`);
    for (const _ of [1, 2]) {
      w.clock.advance(20 * MIN);
      await w.run();
    }
    expect(w.events).toHaveLength(1);

    const restored = await new SessionRestore({ sessions: w.svc, tracks: () => Promise.reject(new Error("no track is read here")), clock: w.clock }).run({ dryRun: true });
    expect(restored).toMatchObject({ restored: [], failed: [], skipped: [{ session: S, why: "it exited before tmux went away" }] });
    expect((await w.svc.list()).map((v) => [v.state, v.endedReason])).toEqual([["gone", RAN_UNASKED]]);
  });

  it("ends a pending one after 20 minutes and not before", async () => {
    const w = await clerkWorld();
    await w.until(19);
    expect(w.killed).toEqual([]);
    await w.until(20);
    expect(w.killed).toEqual([S]);
    expect(await w.canary()).toMatchObject({ state: "failed", reason: NO_ANSWER });
    expect(w.events).toEqual([gone(NO_ANSWER)]);
  });

  it.each([["folder trust", TRUST], ["the usage limit", USAGE_BANNER]])("starts the 20 minutes again while it waits for %s", async (_what, text) => {
    const w = await clerkWorld();
    w.screen.text = text;
    await w.until(60);
    expect(w.killed).toEqual([]);
    w.screen.text = EMPTY;
    await w.until(79);
    expect(w.killed).toEqual([]);
    await w.until(80);
    expect(w.killed).toEqual([S]);
  });

  it("starts the 20 minutes again after hours without a clerk run", async () => {
    const w = await clerkWorld();
    await w.until(5);
    w.clock.advance(5 * 60 * MIN);
    await w.run();
    expect(w.killed).toEqual([]);
    w.clock.advance(10 * MIN);
    await w.run();
    expect(w.killed).toEqual([]);
    w.clock.advance(10 * MIN);
    await w.run();
    expect(w.killed).toEqual([S]);
  });

  it("leaves one alone that passed, that has a record of another run, or that has none", async () => {
    for (const arrange of [(w: World) => w.change({ state: "passed" }), (w: World) => w.change({ startedAt: "2020-01-01T00:00:00.000Z", state: "failed" }), (w: World) => rm(w.recordFile)]) {
      const w = await clerkWorld();
      await arrange(w);
      await w.until(30);
      expect(w.killed).toEqual([]);
      expect(w.live.size).toBe(1);
      expect(existsSync(exitedFile(w.stateDir, S))).toBe(false);
    }
  });

  it("ends nothing when the check passed after it was read, or the session started again", async () => {
    const w = await clerkWorld();
    expect(await w.svc.endUnproven(S, "2020-01-01T00:00:00.000Z", NO_ANSWER)).toBeUndefined();
    const end = w.svc.endUnproven.bind(w.svc);
    vi.spyOn(w.svc, "endUnproven").mockImplementation(async (...args) => {
      await w.change({ state: "passed" });
      return end(...args);
    });
    await w.change({ state: "failed", reason: NO_REFUSAL_SEEN });
    await w.run();
    expect(w.killed).toEqual([]);
    expect((await w.canary()).state).toBe("passed");
    expect(existsSync(exitedFile(w.stateDir, S))).toBe(false);
    expect(w.events).toEqual([]);
  });

  it("ends one whose record cannot be read, and replaces the record", async () => {
    const w = await clerkWorld();
    await writeFile(w.recordFile, "{");
    await expect(w.svc.send(S, "go")).rejects.toThrow("has not passed Klyro's check of its hooks");
    await w.run();
    expect(w.killed).toEqual([S]);
    expect(await w.canary()).toMatchObject({ state: "failed", reason: RECORD_UNREADABLE, startedAt: w.session.startedAt });
    expect(w.events).toEqual([gone(RECORD_UNREADABLE)]);
  });

  it("stops nothing when exited.json cannot be written, and ends the session at the next run", async () => {
    const w = await clerkWorld();
    await w.change({ state: "failed", reason: NO_REFUSAL_SEEN });
    const blocked = exitedFile(w.stateDir, S);
    await mkdir(join(blocked, "x"), { recursive: true });
    const report = await w.run();
    expect(w.killed).toEqual([]);
    expect(report.notes.join("\n")).toContain("could not be ended");
    expect(w.events).toEqual([]);
    await rm(blocked, { recursive: true });
    await w.run();
    expect(w.live.size).toBe(0);
    expect(w.events).toEqual([gone(NO_REFUSAL_SEEN)]);
  });

  it("tries again when tmux does not end the session", async () => {
    const w = await clerkWorld();
    await w.change({ state: "failed", reason: NO_REFUSAL_SEEN });
    w.fail.kill = true;
    await w.run();
    expect(w.live.size).toBe(1);
    expect(w.events).toEqual([]);
    delete w.fail.kill;
    await w.run();
    expect(w.live.size).toBe(0);
    expect(w.events).toHaveLength(1);
  });

  it("types nothing into a pending one, and still says once that a menu waits", async () => {
    const w = await clerkWorld();
    await w.ticket();
    await put(activityFile(w.stateDir, S), JSON.stringify({ event: "stop", at: new Date(w.clock.now()).toISOString() }));
    await w.until(19);
    w.screen.text = APPROVE_COMMAND;
    await w.until(60);
    expect(w.typed).toEqual([]);
    expect(w.killed).toEqual([]);
    expect(w.events.map((e) => e.type)).toEqual(["worker-waiting"]);
    w.screen.text = EMPTY;
    await expect(w.svc.compact(S)).rejects.toThrow("has not passed Klyro's check of its hooks");
  });

  it("only says what it would end in a dry run", async () => {
    const w = await clerkWorld();
    await w.change({ state: "failed", reason: NO_REFUSAL_SEEN });
    const before = await readFile(w.recordFile, "utf8");
    expect((await w.run(true)).actions).toContain(`would end ${S}`);
    expect(w.killed).toEqual([]);
    expect(w.events).toEqual([]);
    expect(await readFile(w.recordFile, "utf8")).toBe(before);
    expect(existsSync(exitedFile(w.stateDir, S))).toBe(false);
  });

  it("shows the reason in klyro session list", async () => {
    const paths = await tempPaths();
    const w = await clerkWorld();
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put(w.session);
    await put(exitedFile(paths.stateDir, S), JSON.stringify({ at: w.session.startedAt, startedAt: w.session.startedAt, reason: NO_ANSWER }));
    let output = "";
    const program = buildProgram({
      env: {}, paths, clock: w.clock, fail: () => {}, interactive: async () => 0,
      run: fakeRunner((name) => (name === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run,
      out: (text) => void (output += text),
    });
    await program.parseAsync(["node", "klyro", "session", "list"]);
    expect(output).toContain(`Klyro ended it: ${NO_ANSWER}`);
  });
});

type World = Awaited<ReturnType<typeof clerkWorld>>;
