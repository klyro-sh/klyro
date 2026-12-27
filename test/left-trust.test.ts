import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { activityFile } from "../src/sessions/activity.js";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { SessionRegistry, type SessionRecord } from "../src/sessions/registry.js";
import { SessionService, type TmuxHost } from "../src/sessions/service.js";
import type { NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { githubParts } from "../src/github/refs.js";
import { parseTicketRef } from "../src/refs.js";
import { FakeClock, tempDir } from "./helpers.js";

/** The real prompt of Claude Code 2.1.346, captured with `tmux capture-pane -p -J` at 200x50; only the folder line was replaced. */
const TRUST_FIXTURE = join(import.meta.dirname, "fixtures", "claude-code", "trust-prompt-2.1.346.txt");

class FakeTmux implements TmuxHost {
  readonly sessions = new Map<string, TmuxSession>();
  readonly screens = new Map<string, string>();
  async newSession(options: NewSessionOptions): Promise<void> {
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "" });
  }
  async list(): Promise<TmuxSession[]> {
    return [...this.sessions.values()];
  }
  readonly keys: string[] = [];
  async send(): Promise<void> {}
  async sendKey(_name: string, key: string): Promise<void> {
    this.keys.push(key);
  }
  async capture(name: string): Promise<string> {
    return this.screens.get(name) ?? "working\n";
  }
  async kill(name: string): Promise<boolean> {
    return this.sessions.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return ["tmux", "attach", name];
  }
}

class FakeWorkspaces {
  async ensureWorktree(ref: ReturnType<typeof parseTicketRef>) {
    return { repoDir: `/repos/${githubParts(ref).repo}`, path: `/wt/${githubParts(ref).repo}/${githubParts(ref).number}`, branch: `klyro/${githubParts(ref).number}` };
  }
  async removeWorktree() {}
}

async function setup() {
  const stateDir = await tempDir();
  const clock = new FakeClock();
  const file = join(stateDir, "sessions.json");
  const registry = new SessionRegistry(file, { clock });
  const tmux = new FakeTmux();
  const svc = new SessionService({ tmux, workspaces: new FakeWorkspaces(), registry, config: parseConfig({}), stateDir, clock });
  const stored = async (name: string) => (await registry.get(name))?.leftTrustAt;
  return { stateDir, clock, file, registry, tmux, svc, stored };
}

const ticket = parseTicketRef("o/r#2");
const W = SessionService.nameFor("worker", ticket);

/** Writes the session's activity record, as its hooks do: "prompt" is a turn, "start" is not. */
async function turn(stateDir: string, name: string, event = "prompt", at = "2026-12-10T12:00:00.000Z"): Promise<void> {
  const file = activityFile(stateDir, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ event, at }));
}

function record(name: string, startedAt = "2026-12-10T11:00:00.000Z"): SessionRecord {
  return { name, role: "worker", ref: "o/r#2", cwd: "/wt/r/2", startedAt };
}

describe("the trust prompt fixture", () => {
  it("reads as the trust prompt", async () => {
    const { svc, tmux } = await setup();
    await svc.startWorker(ticket);
    tmux.screens.set(W, await readFile(TRUST_FIXTURE, "utf8"));
    expect((await svc.list())[0]?.state).toBe("needs-trust");
    for (let n = 1; n <= 9; n++) await expect(svc.choose(W, n)).rejects.toThrow(/only the owner answers that/);
    expect(tmux.keys).toEqual([]);
  });
});

describe("leftTrustAt", () => {
  it("is set once a session is seen past the trust prompt, and kept when the prompt shows again", async () => {
    const { svc, tmux, stored, clock, stateDir } = await setup();
    await svc.startWorker(ticket);
    await turn(stateDir, W);
    tmux.screens.set(W, await readFile(TRUST_FIXTURE, "utf8"));
    await svc.list();
    expect(await stored(W)).toBeUndefined();
    tmux.screens.delete(W);
    const [seen] = await svc.list();
    const at = new Date(clock.now()).toISOString();
    expect(seen?.record.leftTrustAt).toBe(at);
    expect(await stored(W)).toBe(at);
    clock.advance(60_000);
    tmux.screens.set(W, await readFile(TRUST_FIXTURE, "utf8"));
    await svc.list();
    tmux.screens.delete(W);
    await svc.list();
    expect(await stored(W)).toBe(at);
  });

  it("is set for a session at another menu, or exited", async () => {
    const { svc, tmux, stored, stateDir } = await setup();
    await svc.startWorker(ticket);
    await turn(stateDir, W);
    tmux.screens.set(W, " Do you want to proceed?\n ❯ 1. Yes\n   2. No\n");
    await svc.list();
    expect(await stored(W)).toBeDefined();
    const other = parseTicketRef("o/r#3");
    const O = SessionService.nameFor("worker", other);
    await svc.startWorker(other);
    await turn(stateDir, O);
    tmux.sessions.set(O, { name: O, alive: false, exitCode: 1, createdAt: "" });
    await svc.list();
    expect(await stored(O)).toBeDefined();
  });

  it("is not set by capture while the prompt shows, nor by a read of a few lines from the bottom", async () => {
    const { svc, tmux, stored, stateDir } = await setup();
    await svc.startWorker(ticket);
    await turn(stateDir, W);
    const prompt = await readFile(TRUST_FIXTURE, "utf8");
    tmux.screens.set(W, prompt);
    expect(await svc.capture(W)).toBe(prompt);
    expect(await stored(W)).toBeUndefined();
    // The bottom lines of the real prompt are blank: a short read must not count as running.
    tmux.capture = async (name: string, lines?: number) => (lines === undefined ? prompt : "\n\n\n");
    await svc.capture(W, 3);
    expect(await stored(W)).toBeUndefined();
    tmux.capture = async () => "working\n";
    await svc.capture(W);
    expect(await stored(W)).toBeDefined();
  });

  it("reads a styled whole-screen capture without its escape codes, so a styled prompt is still the prompt", async () => {
    const { svc, tmux, stored, stateDir } = await setup();
    await svc.startWorker(ticket);
    await turn(stateDir, W);
    const styled = (await readFile(TRUST_FIXTURE, "utf8")).replace("Yes, I trust this folder", "Yes, I\x1b[1m trust\x1b[0m this folder").replace("Do you trust", "Do you\x1b[2m trust\x1b[0m");
    const prompt = await readFile(TRUST_FIXTURE, "utf8");
    // Listing reads the plain screen; only the peek-style read asks for styles.
    tmux.capture = async (_name: string, _lines?: number, options?: { readonly styles?: boolean }) => (options?.styles === true ? styled : prompt);
    expect(await svc.capture(W, undefined, { styles: true })).toBe(styled);
    expect(await stored(W)).toBeUndefined();
  });

  it("does not wait long for a held registry lock, and is set on a later list", async () => {
    const { svc, file, stored, clock, stateDir } = await setup();
    await svc.startWorker(ticket);
    await turn(stateDir, W);
    await writeFile(`${file}.lock`, `${process.pid}\n`);
    const before = clock.now();
    const [seen] = await svc.list();
    expect(clock.now() - before).toBeLessThanOrEqual(6_000);
    expect(seen?.state).toBe("running");
    expect(await stored(W)).toBeUndefined();
    await rm(`${file}.lock`);
    await svc.list();
    expect(await stored(W)).toBeDefined();
  });

  it("never waits on the sessions lock, so a start that lists while holding it does not deadlock", async () => {
    const { svc, stateDir, stored, clock } = await setup();
    await svc.startWorker(ticket);
    await turn(stateDir, W);
    await writeFile(join(stateDir, "sessions.lock"), `${process.pid}\n`);
    const before = clock.now();
    await svc.list();
    expect(clock.now()).toBe(before);
    expect(await stored(W)).toBeDefined();
  });

  it("is not set from the screen alone: a blank startup screen with no turn recorded leaves it unset", async () => {
    const { svc, tmux, stored, stateDir } = await setup();
    await svc.startWorker(ticket);
    tmux.screens.set(W, "\n");
    // The second start lists the first worker right after its launch, before Claude Code drew anything.
    await svc.startWorker(parseTicketRef("o/r#3"));
    expect(await stored(W)).toBeUndefined();
    await turn(stateDir, W, "start");
    await svc.list();
    await svc.capture(W);
    expect(await stored(W)).toBeUndefined();
    // A turn recorded by an earlier run of the same name, left because that run was never stopped, does not count.
    await turn(stateDir, W, "stop", "2026-12-10T11:00:00.000Z");
    await svc.list();
    await svc.capture(W);
    expect(await stored(W)).toBeUndefined();
    // Once its hooks record a turn, the list a start runs under the sessions lock sets it.
    await turn(stateDir, W);
    await svc.startWorker(parseTicketRef("o/r#4"));
    expect(await stored(W)).toBeDefined();
  });
});

describe("SessionRegistry under its lock", () => {
  it("keeps both records when a put races a markLeftTrust", async () => {
    const { clock, registry, file } = await setup();
    await registry.put(record("a"));
    clock.standStill();
    await Promise.all([registry.put(record("b")), registry.markLeftTrust("a", "2026-12-10T11:00:00.000Z", "2026-12-10T12:00:00.000Z")]);
    const saved = JSON.parse(await readFile(file, "utf8")) as { sessions: SessionRecord[] };
    expect(saved.sessions.map((r) => r.name).sort()).toEqual(["a", "b"]);
    expect(saved.sessions.find((r) => r.name === "a")?.leftTrustAt).toBe("2026-12-10T12:00:00.000Z");
  });

  it("changes nothing for another startedAt, and never sets it twice", async () => {
    const { registry, file } = await setup();
    await registry.put(record("a"));
    const before = await readFile(file, "utf8");
    expect(await registry.markLeftTrust("a", "2026-12-10T11:30:00.000Z", "2026-12-10T12:00:00.000Z")).toBe(false);
    expect(await readFile(file, "utf8")).toBe(before);
    expect(await registry.markLeftTrust("a", "2026-12-10T11:00:00.000Z", "2026-12-10T12:00:00.000Z")).toBe(true);
    expect(await registry.markLeftTrust("a", "2026-12-10T11:00:00.000Z", "2026-12-10T13:00:00.000Z")).toBe(false);
    expect((await registry.get("a"))?.leftTrustAt).toBe("2026-12-10T12:00:00.000Z");
  });

  it("writes a new start's record without it", async () => {
    const { registry } = await setup();
    await registry.put(record("a"));
    await registry.markLeftTrust("a", "2026-12-10T11:00:00.000Z", "2026-12-10T12:00:00.000Z");
    await registry.put(record("a", "2026-12-10T14:00:00.000Z"));
    expect((await registry.get("a"))?.leftTrustAt).toBeUndefined();
  });
});
