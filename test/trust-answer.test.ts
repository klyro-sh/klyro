import { mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { createSessionService } from "../src/context.js";
import { resolvePaths } from "../src/paths.js";
import type { StartedRole } from "../src/runtimes/choices.js";
import { activityFile } from "../src/sessions/activity.js";
import { CLAUDE_CODE_SCREEN } from "../src/runtimes/claude-code/screen.js";
import type { RuntimeScreen, ScreenReader } from "../src/runtimes/types.js";
import { SessionRegistry, type SessionRecord } from "../src/sessions/registry.js";
import { CURSOR_MOVED, KEY_MAY_BE_SENT, SessionError, TrustKeySentError, SessionService, type TmuxHost, type TrustPromptTarget } from "../src/sessions/service.js";
import { type NamedKey, Tmux, type NewSessionOptions, type TmuxSession } from "../src/sessions/tmux.js";
import { projectFolderName } from "../src/runtimes/claude-code/transcripts.js";
import { CODEX_SCREEN } from "../src/runtimes/codex/screen.js";
import { trustScreen } from "./fixtures/codex/screens-0.180.0.js";
import { plainScreen } from "../src/sessions/screen-redact.js";
import { FakeClock, fakeRunner, tempDir } from "./helpers.js";

/** Real prompts of Claude Code 2.1.346 (`tmux capture-pane -p -J` at 200x50); only the folder line is the fixed path. */
const FIXTURES = ["trust-prompt-2.1.346.txt", "trust-prompt-git-2.1.346.txt"];
const FIXED_FOLDER = "/tmp/klyro-trust-fixture";
const ON_NO = " ❯ No, exit\n   Yes, I trust this folder";
const ON_TRUST = "   No, exit\n ❯ Yes, I trust this folder";

let raw: Record<string, string> = {};
beforeAll(async () => {
  raw = Object.fromEntries(await Promise.all(FIXTURES.map(async (f) => [f, await readFile(join(import.meta.dirname, "fixtures", "claude-code", f), "utf8")] as const)));
});

/** A fake tmux that records every capture and key, and shows the screens it is given in turn (the last one again). */
class FakeTmux implements TmuxHost {
  readonly calls: string[] = [];
  readonly sessions = new Map<string, TmuxSession>();
  screens: string[] = [];
  async newSession(options: NewSessionOptions): Promise<void> {
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "" });
  }
  async list(): Promise<TmuxSession[]> {
    return [...this.sessions.values()];
  }
  async send(name: string, text: string): Promise<void> {
    this.calls.push(`send ${name} ${text}`);
  }
  async sendKey(name: string, key: string): Promise<void> {
    this.calls.push(`sendKey ${name} ${key}`);
  }
  async sendNamedKey(name: string, key: NamedKey): Promise<void> {
    this.calls.push(key);
  }
  async capture(): Promise<string> {
    this.calls.push("capture");
    return (this.screens.length > 1 ? this.screens.shift() : this.screens[0]) ?? "";
  }
  async kill(name: string): Promise<boolean> {
    return this.sessions.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return ["tmux", "attach", name];
  }
  get keys(): string[] {
    return this.calls.filter((c) => c !== "capture");
  }
}

const NAME = "klyro-worker-o-r-2-abcdef";

async function setup(options: { fixture?: string; record?: Partial<SessionRecord>; screens?: (role: StartedRole) => RuntimeScreen } = {}) {
  const stateDir = await tempDir();
  const cwd = await tempDir();
  const projects = join(await tempDir(), "projects");
  await mkdir(projects);
  const clock = new FakeClock();
  const registry = new SessionRegistry(join(stateDir, "sessions.json"), { clock });
  const tmux = new FakeTmux();
  const startedAt = new Date(clock.now() - 60_000).toISOString();
  await registry.put({ name: NAME, role: "worker", ref: "o/r#2", cwd, startedAt, ...options.record });
  tmux.sessions.set(NAME, { name: NAME, alive: true, createdAt: "" });
  const svc = new SessionService({ tmux, workspaces: { ensureWorktree: async () => ({ repoDir: "", path: "", branch: "" }), removeWorktree: async () => {} }, registry, config: parseConfig({}), stateDir, clock, env: { CLAUDE_CONFIG_DIR: dirname(projects) }, home: "/home/owner", ...(options.screens !== undefined ? { screens: options.screens } : {}) });
  const prompt = raw[options.fixture ?? FIXTURES[0]!]!.replace(FIXED_FOLDER, cwd);
  const moved = prompt.replace(ON_NO, ON_TRUST);
  const expected: TrustPromptTarget = { folder: cwd, role: options.record?.role === "manager" ? "manager" : "worker", startedAt };
  return { stateDir, cwd, projects, clock, registry, tmux, svc, prompt, moved, expected };
}

describe("the real trust prompt", () => {
  it.each(FIXTURES)("%s passes every check with the cursor on No, and fails (g) with it expected on the trust line", async (fixture) => {
    const w = await setup({ fixture });
    expect(w.moved).not.toBe(w.prompt);
    w.tmux.screens = [w.prompt];
    expect(await w.svc.trustProblems(NAME, w.expected)).toEqual([]);
    const onTrust = await w.svc.trustProblems(NAME, w.expected, "trust");
    expect(onTrust).toEqual([expect.objectContaining({ check: "g", cursorStillOnNo: true })]);
    expect(w.tmux.keys).toEqual([]);
    w.tmux.screens = [w.moved];
    expect(await w.svc.trustProblems(NAME, w.expected, "trust")).toEqual([]);
  });

  it("is still refused by choose, for every option number", async () => {
    const w = await setup();
    w.tmux.screens = [w.prompt];
    for (let n = 1; n <= 9; n++) await expect(w.svc.choose(NAME, n)).rejects.toThrow(/only the owner answers that/);
    expect(w.tmux.keys).toEqual([]);
  });
});

describe("answerTrust", () => {
  it("presses Down, checks the screen again, then Enter", async () => {
    const w = await setup();
    w.tmux.screens = [w.prompt, w.moved];
    await w.svc.answerTrust(NAME, w.expected);
    expect(w.tmux.calls).toEqual(["capture", "Down", "capture", "Enter"]);
  });

  it("looks again while the cursor is still on No, exit", async () => {
    const w = await setup();
    w.tmux.screens = [w.prompt, w.prompt, w.prompt, w.moved];
    await w.svc.answerTrust(NAME, w.expected);
    expect(w.tmux.calls).toEqual(["capture", "Down", "capture", "capture", "capture", "Enter"]);
    expect(w.clock.sleeps).toEqual([100, 100]);
  });

  it("gives up 2 s after Down when the cursor never moves, and sends no Enter", async () => {
    const w = await setup();
    w.tmux.screens = [w.prompt];
    const error = await w.svc.answerTrust(NAME, w.expected).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TrustKeySentError);
    expect((error as Error).message).toMatch(/\(g\)/);
    expect((error as Error).message).toContain(CURSOR_MOVED);
    expect(w.clock.sleeps).toEqual(Array(20).fill(100));
    const afterDown = w.tmux.calls.slice(w.tmux.calls.indexOf("Down") + 1);
    expect(afterDown).toEqual(Array(21).fill("capture"));
    expect(w.tmux.keys).toEqual(["Down"]);
    // The clock started at Down's time and ends exactly 2000 ms later.
    expect(w.clock.sleeps.reduce((a, b) => a + b, 0)).toBe(2000);
  });

  it.each([
    ["another folder", (w: Awaited<ReturnType<typeof setup>>) => w.moved.replace(w.cwd, "/other/path")],
    ["no cursor", (w: Awaited<ReturnType<typeof setup>>) => w.moved.replace("❯", " ")],
    ["the cursor on both options", (w: Awaited<ReturnType<typeof setup>>) => w.prompt.replace("   Yes, I trust", " ❯ Yes, I trust")],
  ])("stops at once when the screen after Down shows %s", async (_what, after) => {
    const w = await setup();
    w.tmux.screens = [w.prompt, after(w)];
    await expect(w.svc.answerTrust(NAME, w.expected)).rejects.toThrow(CURSOR_MOVED);
    expect(w.tmux.calls).toEqual(["capture", "Down", "capture"]);
  });

  it("refuses while another call holds the session's trust lock", async () => {
    const w = await setup();
    w.tmux.screens = [w.prompt, w.moved];
    const lock = join(w.stateDir, `trust-${NAME}.lock`);
    await writeFile(lock, `${process.pid}\n`);
    await expect(w.svc.answerTrust(NAME, w.expected)).rejects.toThrow(SessionError);
    expect(w.tmux.calls).toEqual([]);
    expect(await readFile(lock, "utf8")).toBe(`${process.pid}\n`);
  });

  it.each(["../x", "a/b"])("refuses the name %s before creating any file", async (name) => {
    const w = await setup();
    const before = await readdir(w.stateDir);
    await expect(w.svc.answerTrust(name, w.expected)).rejects.toThrow(SessionError);
    expect(await readdir(w.stateDir)).toEqual(before);
    expect(await readdir(dirname(w.stateDir))).not.toContain("x");
    expect(w.tmux.calls).toEqual([]);
  });

  it("refuses on a tmux host that cannot send a named key, before any capture", async () => {
    const w = await setup();
    const { sendNamedKey: _gone, ...rest } = w.tmux;
    const host = Object.assign(Object.create(Object.getPrototypeOf(w.tmux)), rest, { sendNamedKey: undefined }) as TmuxHost;
    const svc = new SessionService({ tmux: host, workspaces: { ensureWorktree: async () => ({ repoDir: "", path: "", branch: "" }), removeWorktree: async () => {} }, registry: w.registry, config: parseConfig({}), stateDir: w.stateDir, clock: w.clock });
    await expect(svc.answerTrust(NAME, w.expected)).rejects.toThrow(/cannot send a named key/);
    expect(w.tmux.calls).toEqual([]);
  });

  const screens: Array<[string, (w: Awaited<ReturnType<typeof setup>>) => string]> = [
    ["the options in the other order", (w) => w.prompt.replace(ON_NO, " ❯ Yes, I trust this folder\n   No, exit")],
    ["a third option line", (w) => w.prompt.replace(ON_NO, `${ON_NO}\n   No, exit`)],
    ["numbered options", (w) => w.prompt.replace(ON_NO, " ❯ 1. No, exit\n   2. Yes, I trust this folder")],
    ["no footer", (w) => w.prompt.replace(" enter to confirm · esc to cancel", "")],
    ["an uppercase footer", (w) => w.prompt.replace("enter to confirm", "Enter to confirm")],
    ["a longer trust label", (w) => w.prompt.replace("Yes, I trust this folder", "Yes, I trust this folder and its parents")],
    ["the cursor on the trust line", (w) => w.moved],
    ["no cursor", (w) => w.prompt.replace("❯", " ")],
    ["the cursor on both options", (w) => w.prompt.replace("   Yes, I trust", " ❯ Yes, I trust")],
    ["a cursor line above the block", (w) => `❯ something\n${w.prompt}`],
    ["the folder twice", (w) => w.prompt.replace(` ${w.cwd}`, ` ${w.cwd}\n ${w.cwd}`)],
    ["no rule line", (w) => w.prompt.replace(/─+/, "")],
    ["no Accessing workspace line", (w) => w.prompt.replace(" Accessing workspace:", "")],
    ["two Accessing workspace lines", (w) => w.prompt.replace(" Accessing workspace:", " Accessing workspace:\n Accessing workspace:")],
    ["the folder cut with …", (w) => w.prompt.replace(` ${w.cwd}`, ` ${w.cwd.slice(0, 10)}…`)],
    ["a menu below the footer", (w) => `${w.prompt.trimEnd()}\n Do you want to proceed?\n ❯ 1. Yes\n`],
    ["text below the footer", (w) => `${w.prompt.trimEnd()}\n hello\n`],
    [
      "a permission menu under a fake rule and header",
      (w) => `\n${"─".repeat(80)}\n Accessing workspace:\n\n ${w.cwd}\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n enter to confirm · esc to cancel\n`,
    ],
    ["a running session", () => "> working on it\n"],
  ];
  it.each(screens)("refuses %s at the first capture and sends no key", async (_what, screen) => {
    const w = await setup();
    w.tmux.screens = [screen(w)];
    await expect(w.svc.answerTrust(NAME, w.expected)).rejects.toThrow(SessionError);
    expect(w.tmux.calls).toEqual(["capture"]);
  });

  it.each([
    ["another folder", (w: Awaited<ReturnType<typeof setup>>) => ({ ...w.expected, folder: "/other/path" }), "b"],
    ["the folder with a suffix", (w: Awaited<ReturnType<typeof setup>>) => ({ ...w.expected, folder: `${w.cwd}-x` }), "b"],
    ["another role", (w: Awaited<ReturnType<typeof setup>>) => ({ ...w.expected, role: "manager" as const }), "a"],
    ["another start", (w: Awaited<ReturnType<typeof setup>>) => ({ ...w.expected, startedAt: "2026-12-10T10:00:00.000Z" }), "a"],
  ])("refuses %s and sends no key", async (_what, expected, check) => {
    const w = await setup();
    w.tmux.screens = [w.prompt];
    expect((await w.svc.trustProblems(NAME, expected(w))).map((p) => p.check)).toContain(check);
    await expect(w.svc.answerTrust(NAME, expected(w))).rejects.toThrow(SessionError);
    expect(w.tmux.keys).toEqual([]);
  });

  it("refuses a gone session, and a folder that no longer resolves", async () => {
    const w = await setup();
    w.tmux.screens = [w.prompt];
    w.tmux.sessions.clear();
    await expect(w.svc.answerTrust(NAME, w.expected)).rejects.toThrow(/\(a\)/);
    const v = await setup();
    v.tmux.screens = [v.prompt];
    await rm(v.cwd, { recursive: true });
    expect((await v.svc.trustProblems(NAME, v.expected)).map((p) => p.check)).toContain("b");
    await expect(v.svc.answerTrust(NAME, v.expected)).rejects.toThrow(/\(b\)/);
    expect([...w.tmux.keys, ...v.tmux.keys]).toEqual([]);
  });

  it("never believes the prompt of a session that has had a turn", async () => {
    const activity = async (w: Awaited<ReturnType<typeof setup>>, event: string) => {
      const file = activityFile(w.stateDir, NAME);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ event, at: new Date(w.clock.now()).toISOString() }));
    };
    const marked = await setup();
    await marked.registry.markLeftTrust(NAME, marked.expected.startedAt, new Date(marked.clock.now()).toISOString());
    await activity(marked, "start");
    const transcript = await setup();
    await activity(transcript, "start");
    const folder = join(transcript.projects, projectFolderName(transcript.cwd));
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "s.jsonl"), "{}\n");
    const prompted = await setup();
    await activity(prompted, "prompt");
    const stopped = await setup();
    await activity(stopped, "stop");
    for (const w of [marked, transcript, prompted, stopped]) {
      w.tmux.screens = [w.prompt, w.moved];
      await expect(w.svc.answerTrust(NAME, w.expected)).rejects.toThrow(/\(e\)/);
      expect(w.tmux.keys).toEqual([]);
    }
  });
  it("does not count a turn an earlier run of the same name left behind", async () => {
    const w = await setup();
    // Only stop removes the activity file: a run that ended without it leaves its last record.
    const file = activityFile(w.stateDir, NAME);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ event: "stop", at: new Date(Date.parse(w.expected.startedAt) - 60_000).toISOString() }));
    w.tmux.screens = [w.prompt];
    expect((await w.svc.trustProblems(NAME, w.expected)).map((p) => p.check)).not.toContain("e");
    w.tmux.screens = [w.prompt, w.moved];
    await w.svc.answerTrust(NAME, w.expected);
    expect(w.tmux.keys).toEqual(["Down", "Enter"]);
  });
});

/** Claude Code's reader with other trust keys, as a runtime with its own prompt would press; the fake tmux records any key name. */
const OTHER_KEYS: ScreenReader = { ...CLAUDE_CODE_SCREEN, trust: { ...CLAUDE_CODE_SCREEN.trust, keys: { toTrust: "Up" as NamedKey, confirm: "Space" as NamedKey } } };
const workerOnly = (role: StartedRole): RuntimeScreen => (role === "worker" ? { reader: OTHER_KEYS, runtimeName: "Other AI", kind: "claude-code" } : { reader: CLAUDE_CODE_SCREEN, runtimeName: "Claude Code", kind: "claude-code" });

describe("answerTrust with the role's runtime's reader", () => {
  it("presses a worker's runtime's own keys", async () => {
    const w = await setup({ screens: workerOnly });
    w.tmux.screens = [w.prompt, w.moved];
    await w.svc.answerTrust(NAME, w.expected);
    expect(w.tmux.calls).toEqual(["capture", "Up", "capture", "Space"]);
  });

  it("presses Down then Enter for a manager, whose role has no override", async () => {
    const w = await setup({ screens: workerOnly, record: { role: "manager" } });
    w.tmux.screens = [w.prompt, w.moved];
    await w.svc.answerTrust(NAME, w.expected);
    expect(w.tmux.calls).toEqual(["capture", "Down", "capture", "Enter"]);
  });

  it("still runs every check before the confirm key: (e) refuses, and a changed folder after Up sends no Space", async () => {
    const turned = await setup({ screens: workerOnly });
    await turned.registry.markLeftTrust(NAME, turned.expected.startedAt, new Date(turned.clock.now()).toISOString());
    turned.tmux.screens = [turned.prompt, turned.moved];
    await expect(turned.svc.answerTrust(NAME, turned.expected)).rejects.toThrow(/\(e\)/);
    expect(turned.tmux.keys).toEqual([]);
    const moved = await setup({ screens: workerOnly });
    moved.tmux.screens = [moved.prompt, moved.moved.replace(moved.cwd, "/tmp/elsewhere")];
    await expect(moved.svc.answerTrust(NAME, moved.expected)).rejects.toThrow(/\(d\)/);
    expect(moved.tmux.keys).toEqual(["Up"]);
  });
});

describe("answerTrust on Codex's reader", () => {
  const screens = (): RuntimeScreen => ({ reader: CODEX_SCREEN, runtimeName: "Codex CLI", kind: "codex" });

  /** A worker at Codex's prompt for its own folder and clone. */
  async function codex() {
    const clone = await realpath(await tempDir());
    const w = await setup({ screens, record: { worktree: { repoDir: clone, path: "", branch: "klyro/2" } } });
    const screen = plainScreen(trustScreen({ folder: w.cwd, clone }));
    w.tmux.screens = [screen];
    return { ...w, clone, screen };
  }

  it("presses Enter once, straight after the one capture that passed", async () => {
    const w = await codex();
    expect(await w.svc.trustProblems(NAME, w.expected)).toEqual([]);
    w.tmux.calls.length = 0;
    await w.svc.answerTrust(NAME, w.expected);
    expect(w.tmux.calls).toEqual(["capture", "Enter"]);
  });

  it("passes by the real path of a state folder behind a link", async () => {
    const real = await realpath(await tempDir());
    const link = join(await tempDir(), "state");
    await symlink(real, link);
    for (const part of ["clone", "work"]) await mkdir(join(real, part));
    const w = await setup({ screens, record: { cwd: join(link, "work"), worktree: { repoDir: join(link, "clone"), path: "", branch: "klyro/2" } } });
    const expected = { ...w.expected, folder: join(link, "work") };
    w.tmux.screens = [plainScreen(trustScreen({ folder: expected.folder, clone: join(real, "clone") }))];
    await w.svc.answerTrust(NAME, expected);
    expect(w.tmux.calls).toEqual(["capture", "Enter"]);
    // Neither name of the clone: the problems are those for its real one.
    w.tmux.screens = [plainScreen(trustScreen({ folder: expected.folder, clone: "/elsewhere" }))];
    expect(await w.svc.trustProblems(NAME, expected)).toEqual([{ check: "d", text: `(d) the prompt does not show the clone ${join(real, "clone")}, whole and in its place` }]);
  });

  it.each([
    ["the cursor on the second option", "(g)", async (w: Awaited<ReturnType<typeof codex>>) => {
      w.tmux.screens = [w.screen.replace("› 1.", "  1.").replace("  2.", "› 2.")];
    }],
    ["a session that had a turn", "(e)", async (w: Awaited<ReturnType<typeof codex>>) => {
      const file = activityFile(w.stateDir, NAME);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ event: "stop", at: new Date(w.clock.now()).toISOString() }));
    }],
    ["a folder that is not the session's", "(d)", async (w: Awaited<ReturnType<typeof codex>>) => {
      w.tmux.screens = [w.screen.replace(w.cwd, "/elsewhere")];
    }],
    ["a clone that is not the session's", "(d)", async (w: Awaited<ReturnType<typeof codex>>) => {
      w.tmux.screens = [w.screen.replace(w.clone, "/elsewhere")];
    }],
    ["a clone that cannot be resolved", "(b)", async (w: Awaited<ReturnType<typeof codex>>) => {
      await rm(w.clone, { recursive: true });
    }],
  ])("presses nothing on %s, and says why", async (_what, check, arrange) => {
    const w = await codex();
    await arrange(w);
    const error = await w.svc.answerTrust(NAME, w.expected).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionError);
    expect(error).not.toBeInstanceOf(TrustKeySentError);
    expect((error as Error).message).toContain(check);
    for (const text of [CURSOR_MOVED, KEY_MAY_BE_SENT]) expect((error as Error).message).not.toContain(text);
    expect(w.tmux.calls).toEqual(["capture"]);
  });

  it("says that the key may have been sent when the press itself fails, and presses no other", async () => {
    const w = await codex();
    let presses = 0;
    w.tmux.sendNamedKey = async () => {
      presses += 1;
      throw new Error("tmux timed out");
    };
    const error = await w.svc.answerTrust(NAME, w.expected).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionError);
    expect(error).toBeInstanceOf(TrustKeySentError);
    expect((error as Error).message).toContain(KEY_MAY_BE_SENT);
    expect((error as Error).message).toContain("tmux timed out");
    expect(presses).toBe(1);
  });
});

describe("Tmux.sendNamedKey", () => {
  it("presses Down and Enter as key names, and refuses any other string before running tmux", async () => {
    const { run, calls } = fakeRunner(() => ({ code: 0 }));
    const tmux = new Tmux(run, new FakeClock(), {});
    for (const key of ["Up", "1", "Enter\n", "C-c", ""]) await expect(tmux.sendNamedKey("s", key as NamedKey)).rejects.toThrow(/not a key Klyro presses/);
    expect(calls).toEqual([]);
    await tmux.sendNamedKey("s", "Down");
    await tmux.sendNamedKey("s", "Enter");
    expect(calls.map((c) => c.args.slice(2))).toEqual([
      ["send-keys", "-t", "=s:", "Down"],
      ["send-keys", "-t", "=s:", "Enter"],
    ]);
  });
});

describe("the session service the context builds", () => {
  it("takes home and Claude Code's projects folder from the context's env, not the process", async () => {
    const root = await tempDir();
    const env = { HOME: join(root, "home"), CLAUDE_CONFIG_DIR: join(root, "claude-config") };
    const svc = await createSessionService({ paths: resolvePaths(env, env.HOME), run: fakeRunner(() => undefined).run, env });
    const deps = (svc as unknown as { deps: { home?: string } }).deps;
    expect(deps.home).toBe(env.HOME);
    expect(svc.transcriptsFor("worker")?.location).toBe(join(root, "claude-config", "projects"));
  });
});
