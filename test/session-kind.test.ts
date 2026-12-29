import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { SESSION_KINDS, type SessionKind } from "../src/runtimes/choices.js";
import { CLAUDE_CODE_SCREEN } from "../src/runtimes/claude-code/screen.js";
import { projectFolderName } from "../src/runtimes/claude-code/transcripts.js";
import { CODEX_SCREEN } from "../src/runtimes/codex/screen.js";
import { type KnownRuntime, recordedKind, sessionScreen } from "../src/runtimes/index.js";
import type { TranscriptSource } from "../src/runtimes/types.js";
import { recordActivity } from "../src/sessions/activity.js";
import { SessionRegistry, SessionRegistryError, type SessionRecord } from "../src/sessions/registry.js";
import { plainScreen } from "../src/sessions/screen-redact.js";
import { type ResumeStart, SessionError, SessionService, type TmuxHost, TRIAGE_FINISHED_MS, TRIAGE_SESSION, type TrustPromptTarget } from "../src/sessions/service.js";
import type { NamedKey, NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { parseTicketRef } from "../src/refs.js";
import { fakeRuntime } from "./fake-runtime.js";
import * as claude from "./fixtures/claude-code/screens-2.1.346.js";
import * as codex from "./fixtures/codex/screens-0.180.0.js";
import { FakeClock, tempDir } from "./helpers.js";

/** Each question to a transcript source, as `<kind> <method>`. The files behind `writtenAfter` are read for real. */
const asked = vi.hoisted(() => [] as string[]);
const heard = vi.hoisted(() => (kind: string, real: (...args: never[]) => TranscriptSource) => (...args: never[]): TranscriptSource => {
  const note = <T>(method: string, answer: T) => async () => {
    asked.push(`${kind} ${method}`);
    return answer;
  };
  return { ...real(...args), lastWorkAt: note("lastWorkAt", 1), backgroundShells: note("backgroundShells", 0), openBackgroundShells: note("openBackgroundShells", 0) } as TranscriptSource;
});
vi.mock("../src/runtimes/claude-code/transcripts.js", async (original) => {
  const real = await original<typeof import("../src/runtimes/claude-code/transcripts.js")>();
  return { ...real, claudeTranscripts: heard("claude-code", real.claudeTranscripts) };
});
vi.mock("../src/runtimes/codex/transcripts.js", async (original) => {
  const real = await original<typeof import("../src/runtimes/codex/transcripts.js")>();
  return { ...real, codexTranscripts: heard("codex", real.codexTranscripts) };
});
afterEach(() => void asked.splice(0));

class FakeTmux implements TmuxHost {
  readonly live = new Set<string>();
  readonly sent: string[] = [];
  readonly keys: string[] = [];
  /** The screens in turn; the last one stays. */
  screens: string[] = [""];
  async newSession({ name }: NewSessionOptions): Promise<void> {
    this.live.add(name);
  }
  async list(): Promise<TmuxSession[]> {
    return [...this.live].map((name) => ({ name, alive: true, createdAt: "" }));
  }
  async send(_name: string, text: string): Promise<void> {
    this.sent.push(text);
  }
  async sendKey(_name: string, key: string): Promise<void> {
    this.keys.push(key);
  }
  async sendNamedKey(_name: string, key: NamedKey): Promise<void> {
    this.keys.push(key);
  }
  async capture(): Promise<string> {
    return (this.screens.length > 1 ? this.screens.shift() : this.screens[0]) ?? "";
  }
  async kill(name: string): Promise<boolean> {
    return this.live.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return ["tmux", "attach", name];
  }
}

const TICKET = parseTicketRef("o/r#2");
const W = SessionService.nameFor("worker", TICKET);
const PROMPT = await readFile(join(import.meta.dirname, "fixtures", "claude-code", "trust-prompt-2.1.346.txt"), "utf8");
const ON_CODEX = { runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx", allowPreviewRuntime: true } } };

/** Each kind's own screens, and what Klyro must make of them. */
const SCREENS = {
  "claude-code": { name: "Claude Code", reader: CLAUDE_CODE_SCREEN, empty: claude.EMPTY_SCREEN, typed: claude.TYPED_SCREEN, menu: " Do you want to proceed?\n ❯ 1. Yes\n   2. No\n", keys: ["Down", "Enter"] },
  codex: { name: "Codex CLI", reader: CODEX_SCREEN, empty: codex.EMPTY, typed: codex.TYPED, menu: codex.APPROVE_COMMAND, keys: ["Enter"] },
} as const;

/** The session's own kind, and a config that binds the worker role to the other one. The first config names no runtime of the session's kind at all. */
const MIXES = [
  ["on Codex while its role is on Claude Code", "codex", {}],
  ["on Claude Code while its role is on Codex", "claude-code", ON_CODEX],
] as const satisfies readonly (readonly [string, SessionKind, object])[];

async function world(kind: SessionKind, config: object, over: Partial<SessionRecord> = {}, resolve?: KnownRuntime) {
  const base = await realpath(await tempDir());
  const [stateDir, cwd, clone, projects] = ["state", "work", "clone", "claude/projects"].map((part) => join(base, part)) as [string, string, string, string];
  for (const folder of [stateDir, cwd, clone, projects]) await mkdir(folder, { recursive: true });
  const clock = new FakeClock();
  const file = join(stateDir, "sessions.json");
  const registry = new SessionRegistry(file, { clock });
  const tmux = new FakeTmux();
  const record: SessionRecord = {
    name: W,
    role: "worker",
    ref: "o/r#2",
    cwd,
    worktree: { repoDir: clone, path: cwd, branch: "klyro/2" },
    startedAt: new Date(clock.now() - 60_000).toISOString(),
    ...recordedKind(kind),
    ...over,
  };
  await registry.put(record);
  tmux.live.add(record.name);
  const svc = new SessionService({
    tmux,
    workspaces: { ensureWorktree: async () => ({ repoDir: clone, path: cwd, branch: "klyro/2" }), removeWorktree: async () => {} },
    registry,
    config: parseConfig(config),
    stateDir,
    clock,
    env: { CLAUDE_CONFIG_DIR: dirname(projects), KLYRO_STATE_DIR: stateDir },
    home: join(base, "home"),
    ...(resolve !== undefined ? { resolveRuntime: () => resolve } : {}),
  });
  const trust = kind === "codex" ? plainScreen(codex.trustScreen({ folder: cwd, clone })) : PROMPT.replace("/tmp/klyro-trust-fixture", cwd);
  /** The screens of a prompt that is answered as it should be. */
  const answered = kind === "codex" ? [trust] : [trust, trust.replace(" ❯ No, exit\n   Yes, I trust", "   No, exit\n ❯ Yes, I trust")];
  const expected: TrustPromptTarget = { folder: cwd, role: "worker", startedAt: record.startedAt };
  /** The record as the file holds it. */
  const stored = async () => ((JSON.parse(await readFile(file, "utf8")) as { sessions: SessionRecord[] }).sessions.find((r) => r.name === record.name));
  const turn = (at = clock.now(), transcriptPath?: string) => recordActivity(stateDir, record.name, { event: "stop", ...(transcriptPath !== undefined ? { transcriptPath } : {}) }, at);
  return { base, stateDir, cwd, projects, clock, file, registry, tmux, svc, record, trust, answered, expected, stored, turn };
}

/** Writes a transcript of `kind` for the folder `cwd`, now. */
async function transcript(w: Awaited<ReturnType<typeof world>>, kind: SessionKind) {
  if (kind === "claude-code") {
    const folder = join(w.projects, projectFolderName(w.cwd));
    await mkdir(folder, { recursive: true });
    return writeFile(join(folder, "s.jsonl"), "{}\n");
  }
  const folder = join(w.stateDir, "codex-home", "sessions", "2026", "12", "10");
  const id = "01990000-0000-7000-8000-00000000000a";
  await mkdir(folder, { recursive: true });
  return writeFile(join(folder, `rollout-2026-12-10T12-00-00-${id}.jsonl`), `${JSON.stringify({ timestamp: "2026-12-10T12:00:00.000Z", type: "session_meta", payload: { session_id: id, id, cwd: w.cwd } })}\n`);
}

describe.each(MIXES)("a session %s", (_what, kind, config) => {
  const own = SCREENS[kind];
  const other = kind === "codex" ? "claude-code" : "codex";

  it("is listed with the state its own screens show", async () => {
    const w = await world(kind, config);
    for (const [screen, state] of [[own.menu, "needs-attention"], [w.trust, "needs-trust"], [own.empty, "running"]] as const) {
      w.tmux.screens = [plainScreen(screen)];
      expect((await w.svc.list())[0]?.state).toBe(state);
    }
    expect(await w.svc.screenReaderOf(W)).toBe(own.reader);
  });

  it("names its own runtime for a menu, and takes a choice of that menu", async () => {
    const w = await world(kind, config);
    w.tmux.screens = [plainScreen(own.menu)];
    await expect(w.svc.send(W, "go on")).rejects.toThrow(`${W} shows a ${own.name} menu waiting for a choice`);
    await w.svc.choose(W, 1);
    expect([w.tmux.sent, w.tmux.keys]).toEqual([[], ["1"]]);
  });

  it("gets a message typed by its own rules", async () => {
    const w = await world(kind, config);
    w.tmux.screens = [own.empty];
    await w.svc.send(W, "go on", { emptyBox: true });
    expect(w.tmux.sent).toEqual(["go on"]);
    if (kind === "codex") {
      await expect(w.svc.send(W, "!ls")).rejects.toThrow(CODEX_SCREEN.messageProblem?.("!ls") ?? "no text");
      w.tmux.screens = ["no box here"];
      await expect(w.svc.send(W, "more")).rejects.toThrow("No empty input box was found");
    } else {
      // Claude Code takes any text, and its box is not looked at unasked.
      await w.svc.send(W, "!ls");
    }
    expect(w.tmux.sent).toEqual(kind === "codex" ? ["go on"] : ["go on", "!ls"]);
  });

  it("is compacted on its own empty box, and not over a typed line", async () => {
    const w = await world(kind, config);
    await w.turn();
    w.tmux.screens = [own.typed];
    await expect(w.svc.compact(W)).rejects.toThrow("has text typed in its input box");
    w.tmux.screens = [own.empty];
    await w.svc.compact(W);
    expect(w.tmux.sent).toEqual(["/compact"]);
  });

  it.each(["list", "capture"] as const)("%s sets leftTrustAt only once its own trust prompt is gone", async (how) => {
    const w = await world(kind, config);
    await w.turn();
    const look = () => (how === "list" ? w.svc.list() : w.svc.capture(W));
    w.tmux.screens = [w.trust];
    await look();
    expect((await w.stored())?.leftTrustAt).toBeUndefined();
    w.tmux.screens = [plainScreen(own.empty)];
    await look();
    expect((await w.stored())?.leftTrustAt).toBe(new Date(w.clock.now()).toISOString());
  });

  it("has its trust prompt answered with its own runtime's keys", async () => {
    const w = await world(kind, config);
    w.tmux.screens = [...w.answered];
    await w.svc.answerTrust(W, w.expected);
    expect(w.tmux.keys).toEqual(own.keys);
  });

  it("gets no key when its record is gone or of another start", async () => {
    const w = await world(kind, config);
    w.tmux.screens = [...w.answered];
    const restarted = { ...w.expected, startedAt: new Date(w.clock.now()).toISOString() };
    await expect(w.svc.answerTrust(W, restarted)).rejects.toThrow(/\(a\) .* it was restarted/);
    await w.registry.remove(W);
    const error = await w.svc.answerTrust(W, w.expected).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionError);
    expect((error as Error).message).toContain("(a) ");
    expect(w.tmux.keys).toEqual([]);
  });

  it("gets problem (e), and no key, once its own runtime wrote a transcript in its folder", async () => {
    const w = await world(kind, config);
    w.tmux.screens = [w.trust];
    await transcript(w, other);
    expect(await w.svc.trustProblems(W, w.expected)).toEqual([]);
    await transcript(w, kind);
    expect((await w.svc.trustProblems(W, w.expected)).map((p) => p.check)).toEqual(["e"]);
    await expect(w.svc.answerTrust(W, w.expected)).rejects.toThrow("(e) ");
    expect(w.tmux.keys).toEqual([]);
  });

  it("is looked up in its own runtime's transcripts by list", async () => {
    const w = await world(kind, config);
    await w.turn(w.clock.now(), "/t.jsonl");
    w.tmux.screens = [plainScreen(own.empty)];
    await w.svc.list();
    expect(asked).toEqual([`${kind} lastWorkAt`, `${kind} backgroundShells`]);
  });

  it("is looked up in its own runtime's transcripts when it is a triage that may have finished", async () => {
    const w = await world(kind, kind === "codex" ? {} : { runtimes: { cx: { kind: "codex" } }, sessions: { triage: { runtime: "cx" } } }, { name: TRIAGE_SESSION, role: "triage", ref: "friction" });
    await w.turn(w.clock.now(), "/t.jsonl");
    w.clock.advance(TRIAGE_FINISHED_MS);
    w.tmux.screens = [own.empty];
    expect(await w.svc.stopFinishedTriage()).toEqual({ kind: "stopped", recordLeft: false });
    expect(asked).toContain(`${kind} openBackgroundShells`);
    expect(asked.filter((question) => !question.startsWith(`${kind} `))).toEqual([]);
  });
});

describe("the kind on a session's record", () => {
  const FIELDS = ["cwd", "name", "ref", "role", "startedAt", "worktree"];
  const onKind = (kind: SessionKind, id = "cx"): KnownRuntime => ({ ...fakeRuntime({ id }), kind }) as KnownRuntime;
  const again = (cwd: string): ResumeStart => ({ runtime: "cx", argv: ["ai"], launchArgv: ["ai"], settingsSha256: "", cwd, env: {}, prompt: "go on" });

  it.each([["codex", "cx", [...FIELDS, "kind"].sort()], ["claude-code", "cx", FIELDS], ["claude-code", "claude-code", FIELDS]] as const)("is written by a start on a %s runtime with the id %s only off Claude Code", async (kind, id, fields) => {
    const w = await world(kind, {}, {}, onKind(kind, id));
    w.tmux.live.clear();
    await w.registry.remove(W);
    await w.svc.startWorker(TICKET);
    const stored = await w.stored();
    expect(Object.keys(stored ?? {}).sort()).toEqual(fields);
    expect(stored?.kind).toBe(kind === "codex" ? "codex" : undefined);
  });

  it.each([["codex", "claude-code"], ["claude-code", "codex"], ["claude-code", "claude-code"]] as const)("is that of the new start, on %s, after a restore and a restart of a record of %s", async (kind, before) => {
    const w = await world(before, {}, {}, onKind(kind));
    const kindNow = kind === "codex" ? "codex" : undefined;
    w.tmux.live.clear();
    expect(await w.svc.resume(W, w.record.startedAt, again(w.cwd))).toMatchObject({ kind: "started" });
    expect((await w.stored())?.kind).toBe(kindNow);

    await w.registry.put(w.record);
    const at = w.clock.now();
    await recordActivity(w.stateDir, W, { event: "stop-failure", failure: { error: "server_error", retries: 3, runAt: at } }, at);
    expect(await w.svc.restart(W, w.record.startedAt, at, again(w.cwd))).toMatchObject({ kind: "started" });
    expect((await w.stored())?.kind).toBe(kindNow);
  });

  it("keeps a restore and a restart on a runtime that runs no sessions from starting or killing anything", async () => {
    const w = await world("codex", {}, {}, { ...fakeRuntime({ id: "cx" }), kind: "local-pi" } as unknown as KnownRuntime);
    const refused = { kind: "prepare-failed", message: "a runtime of kind local-pi runs no sessions" };
    const at = w.clock.now();
    await recordActivity(w.stateDir, W, { event: "stop-failure", failure: { error: "server_error", retries: 3, runAt: at } }, at);
    expect(await w.svc.restart(W, w.record.startedAt, at, again(w.cwd))).toEqual(refused);
    expect([...w.tmux.live]).toEqual([W]);

    w.tmux.live.clear();
    expect(await w.svc.resume(W, w.record.startedAt, again(w.cwd))).toEqual(refused);
    expect([...w.tmux.live]).toEqual([]);
    expect(await w.stored()).toEqual(w.record);
  });

  it("is one of the kinds that run sessions, or the file is refused", async () => {
    const w = await world("codex", {});
    for (const kind of ["local-pi", "toString", "", null]) {
      await writeFile(w.file, JSON.stringify({ version: 1, sessions: [{ ...w.record, kind }] }));
      await expect(w.registry.list()).rejects.toThrow(SessionRegistryError);
    }
    expect(() => recordedKind("local-pi")).toThrow("a runtime of kind local-pi runs no sessions");
    expect(SESSION_KINDS.map((kind) => sessionScreen(recordedKind(kind)).kind)).toEqual(SESSION_KINDS);
  });
});
