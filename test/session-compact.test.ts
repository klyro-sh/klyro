import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { wasSentByKlyro } from "../src/away.js";
import type { StartedRole } from "../src/runtimes/choices.js";
import type { SessionActivity } from "../src/sessions/activity.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { WORKER_DENY } from "../src/sessions/sandbox.js";
import { SessionService, type SessionView } from "../src/sessions/service.js";
import type { TmuxSession } from "../src/sessions/tmux.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { EMPTY_SCREEN, GREY_SCREEN, MENU_SCREEN, SUGGESTION, TYPED_SCREEN } from "./fixtures/claude-code/screens-2.1.346.js";

const T0 = Date.UTC(2026, 11, 16, 12, 0, 0);
const MIN = 60_000;
const PERMISSION_SCREEN = "Bash command\n  rm -rf build\nDo you want to proceed?\n\u276f 1. Yes\n  2. Yes, and don't ask again\n  3. No, and tell Claude what to do differently\n";

/**
 * A session service over a fake tmux and a real registry holding one worker
 * `w`. `activity` is what `list` reports for it (undefined: no record), and
 * `styled` is the screen a capture with styles returns; one without styles
 * returns `plain`.
 */
async function setup(options: { activity?: SessionActivity; styled?: string; plain?: string } = {}) {
  const stateDir = await tempDir();
  const sent: Array<[string, string]> = [];
  const captures: unknown[] = [];
  const live: TmuxSession[] = [{ name: "w", alive: true, createdAt: "" }];
  const registry = new SessionRegistry(join(stateDir, "sessions.json"));
  await registry.put({ name: "w", role: "worker", ref: "o/r#2", cwd: "/w", startedAt: new Date(T0 - 60 * MIN).toISOString() });
  const screens = { styled: options.styled ?? EMPTY_SCREEN, plain: options.plain ?? "all good\n" };
  const svc = new SessionService({
    tmux: {
      newSession: async () => {},
      list: async () => live,
      send: async (name, text) => {
        sent.push([name, text]);
      },
      sendKey: async () => {},
      capture: async (_name, _lines, opts) => {
        captures.push(opts);
        return opts?.styles === true ? screens.styled : screens.plain;
      },
      kill: async () => true,
      attachCommand: () => [],
    },
    workspaces: { ensureWorktree: async () => ({ repoDir: "/r", path: "/w", branch: "b" }), removeWorktree: async () => {} },
    registry,
    config: parseConfig({}),
    stateDir,
    clock: new FakeClock(T0),
  });
  const list = svc.list.bind(svc);
  svc.list = async () =>
    (await list()).map((v): SessionView => {
      const { activity: _drop, ...rest } = v;
      return options.activity !== undefined ? { ...rest, activity: options.activity } : rest;
    });
  return { svc, sent, captures, stateDir, screens };
}

const idle: SessionActivity = { state: "idle", since: T0 - 5 * MIN };

describe("SessionService.compact", () => {
  it("types exactly /compact into an idle session with an empty box, and records it as Klyro's own", async () => {
    const { svc, sent, stateDir, captures } = await setup({ activity: idle });
    await svc.compact("w");
    expect(sent).toEqual([["w", "/compact"]]);
    expect(captures).toContainEqual({ styles: true });
    expect(await wasSentByKlyro(stateDir, "w", "/compact")).toBe(true);
  });

  it("types /compact into a session waiting on its manager", async () => {
    const { svc, sent } = await setup({ activity: { state: "waiting-manager", since: T0 } });
    await svc.compact("w");
    expect(sent).toEqual([["w", "/compact"]]);
  });

  it("types /compact into an idle session showing the grey /compact suggestion", async () => {
    const { svc, sent } = await setup({ activity: idle, styled: GREY_SCREEN });
    await svc.compact("w");
    expect(sent).toEqual([["w", "/compact"]]);
  });

  it.each(["working", "quiet", "waiting-permission", "waiting-input", "retrying", "stalled"] as const)("refuses a %s session and sends nothing", async (state) => {
    const { svc, sent } = await setup({ activity: { state, since: T0 } });
    await expect(svc.compact("w")).rejects.toThrow(`w is ${state}`);
    expect(sent).toEqual([]);
  });

  it("refuses a session with no activity record", async () => {
    const { svc, sent } = await setup();
    await expect(svc.compact("w")).rejects.toThrow(/no activity record/);
    expect(sent).toEqual([]);
  });

  it("refuses a box with typed text, and never names the text", async () => {
    const { svc, sent } = await setup({ activity: idle, styled: TYPED_SCREEN });
    const error = await svc.compact("w").then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toMatch(/text typed in its input box/);
    expect(error?.message).not.toContain(SUGGESTION);
    expect(sent).toEqual([]);
  });

  it("refuses a menu in the box", async () => {
    const { svc, sent } = await setup({ activity: idle, styled: MENU_SCREEN });
    await expect(svc.compact("w")).rejects.toThrow(/menu/);
    expect(sent).toEqual([]);
  });

  it("refuses a waiting-permission session showing Claude Code's permission dialog", async () => {
    const { svc, sent } = await setup({ activity: { state: "waiting-permission", since: T0 }, styled: PERMISSION_SCREEN, plain: PERMISSION_SCREEN });
    await expect(svc.compact("w")).rejects.toThrow();
    expect(sent).toEqual([]);
  });

  it("refuses an idle session whose screen shows a permission dialog", async () => {
    const { svc, sent } = await setup({ activity: idle, styled: PERMISSION_SCREEN });
    await expect(svc.compact("w")).rejects.toThrow(/needs-attention/);
    expect(sent).toEqual([]);
  });

  it("fails with find's error on a name Klyro does not know, and sends nothing", async () => {
    const { svc, sent } = await setup({ activity: idle });
    await expect(svc.compact("nobody")).rejects.toThrow(/no Klyro session is named or runs nobody/);
    expect(sent).toEqual([]);
  });

  it("decides on a styled read after find: a line typed since then refuses", async () => {
    const { svc, sent, captures } = await setup({ activity: idle, styled: TYPED_SCREEN, plain: "all good\n" });
    await expect(svc.compact("w")).rejects.toThrow(/text typed/);
    // find's own reads come first, without styles; the deciding read is the last one.
    expect(captures.at(-1)).toEqual({ styles: true });
    expect(captures.slice(0, -1).every((c) => c === undefined)).toBe(true);
    expect(sent).toEqual([]);
  });
});

describe("klyro session compact", () => {
  const TRACK = "o/r#1";
  const MANAGER = "klyro-manager-o-r-1";

  async function run(env: Record<string, string>, target: string, records: Array<{ name: string; role: StartedRole; ref: string; track?: string }>) {
    const paths = await tempPaths();
    const registry = new SessionRegistry(join(paths.stateDir, "sessions.json"));
    for (const r of records) await registry.put({ ...r, cwd: "/w", startedAt: new Date(T0).toISOString() });
    const compacted: string[] = [];
    const list = vi.spyOn(SessionService.prototype, "list").mockImplementation(async () =>
      (await registry.list()).map((record) => ({ record, state: "running" as const, activity: idle })),
    );
    const compact = vi.spyOn(SessionService.prototype, "compact").mockImplementation(async function (this: SessionService, name: string) {
      const view = await this.find(name);
      compacted.push(view.record.name);
      return view;
    });
    let output = "";
    try {
      const program = buildProgram({
        env,
        paths,
        run: fakeRunner(() => undefined).run,
        out: (text) => {
          output += text;
        },
        fail: () => {},
        interactive: async () => 0,
        clock: new FakeClock(T0),
      });
      program.exitOverride();
      const error = await program.parseAsync(["node", "klyro", "session", "compact", target]).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      return { output, error, compacted };
    } finally {
      list.mockRestore();
      compact.mockRestore();
    }
  }

  const manager = { name: MANAGER, role: "manager" as const, ref: TRACK };
  const asManager = { KLYRO_ROLE: "manager", KLYRO_SESSION: MANAGER };
  const worker = (track?: string) => ({ name: "klyro-worker-o-r-2", role: "worker" as const, ref: "o/r#2", ...(track !== undefined ? { track } : {}) });
  const NOT_MANAGER = "`klyro session compact` runs only inside a Klyro manager session";

  it("compacts an idle worker of the caller's track", async () => {
    const r = await run(asManager, "klyro-worker-o-r-2", [manager, worker(TRACK)]);
    expect(r.error).toBeUndefined();
    expect(r.compacted).toEqual(["klyro-worker-o-r-2"]);
    expect(r.output).toBe("Typed /compact into klyro-worker-o-r-2.\n");
  });

  it("compacts a worker named by its issue ref", async () => {
    const r = await run(asManager, "o/r#2", [manager, worker(TRACK)]);
    expect(r.compacted).toEqual(["klyro-worker-o-r-2"]);
  });

  it.each([
    ["another track", worker("o/r#9")],
    ["no track", worker()],
    ["the triage session", { name: "klyro-triage", role: "triage" as const, ref: "friction" }],
  ])("refuses a target with %s", async (_label, target) => {
    const r = await run(asManager, target.name, [manager, target]);
    expect(r.error?.message).toBe(`${target.name} is not a session of your track`);
    expect(r.compacted).toEqual([]);
  });

  it.each([
    ["a worker", { KLYRO_ROLE: "worker", KLYRO_SESSION: "klyro-worker-o-r-2" }],
    ["the owner's terminal", {}],
    ["an unregistered manager", { KLYRO_ROLE: "manager", KLYRO_SESSION: "klyro-manager-x" }],
    ["a manager role on a worker's record", { KLYRO_ROLE: "manager", KLYRO_SESSION: "klyro-worker-o-r-2" }],
    ["an empty session name", { KLYRO_ROLE: "manager", KLYRO_SESSION: "" }],
  ])("refuses %s as the caller", async (_label, env) => {
    const r = await run(env, "klyro-worker-o-r-2", [manager, worker(TRACK)]);
    expect(r.error?.message).toBe(NOT_MANAGER);
    expect(r.compacted).toEqual([]);
  });

  it("leaves workers unable to run any klyro session command", () => {
    expect(WORKER_DENY).toContain("klyro session *");
  });
});
