import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import type { Runner } from "../src/exec.js";
import { githubParts } from "../src/github/refs.js";
import { parseTicketRef } from "../src/refs.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { Workspaces } from "../src/sessions/git.js";
import { SessionService, TRIAGE_SESSION, type TmuxHost } from "../src/sessions/service.js";
import type { NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { FakeClock, tempDir } from "./helpers.js";

/**
 * The argv each session role starts with, recorded from the service before
 * the runtime seam (klyro-sh/klyro#255) as literal arrays: the old
 * `sessions.*` keys and the same values under `runtimes.claude-code` must
 * both still give exactly these.
 */

const noRun: Runner = () => Promise.reject(new Error("no program runs here"));

class FakeTmux implements TmuxHost {
  readonly sessions = new Map<string, TmuxSession & { options: NewSessionOptions }>();
  async newSession(options: NewSessionOptions): Promise<void> {
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "", options });
  }
  async list(): Promise<TmuxSession[]> {
    return [...this.sessions.values()];
  }
  async send(): Promise<void> {}
  async capture(): Promise<string> {
    return "";
  }
  async kill(name: string): Promise<boolean> {
    return this.sessions.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return ["tmux", "attach", name];
  }
}

const ROLES = { manager: { model: "opus", effort: "high" }, worker: { model: "sonnet", effort: "medium", small: { model: "haiku", effort: "low" } } };
const OLD_KEYS = { sessions: { claude: "/opt/claude", permissionMode: "auto", plugin: false, ...ROLES } };
const NEW_KEYS = { runtimes: { "claude-code": { kind: "claude-code", command: "/opt/claude", permissionMode: "auto", plugin: false } }, sessions: ROLES };

const ticket = parseTicketRef("o/r#12");
const small = parseTicketRef("o/r#13");
const track = parseTicketRef("o/r#1");

/** Starts a manager, a worker, a small worker and the triage, and returns each argv with the state folder as `<state>`. */
async function argvs(config: Record<string, unknown>): Promise<Record<string, readonly string[]>> {
  const stateDir = await tempDir();
  const tmux = new FakeTmux();
  const paths = new Workspaces(noRun, stateDir);
  const svc = new SessionService({
    tmux,
    workspaces: {
      ensureWorktree: async (ref) => ({ repoDir: paths.repoDir(githubParts(ref).owner, githubParts(ref).repo), path: paths.worktreePath(ref), branch: `klyro/${githubParts(ref).number}` }),
      removeWorktree: async () => {},
    },
    registry: new SessionRegistry(join(stateDir, "sessions.json")),
    config: parseConfig(config),
    stateDir,
    clock: new FakeClock(),
    pluginDir: "/opt/klyro/plugin",
  });
  await svc.startManager(track);
  await svc.startWorker(ticket, { prompt: "go", track });
  await svc.startWorker(small, { prompt: "go", track, size: "small" });
  await svc.startTriage("triage now");
  const of = (name: string) => (tmux.sessions.get(name)?.options.command ?? []).map((part) => part.replaceAll(stateDir, "<state>"));
  return {
    manager: of(SessionService.nameFor("manager", track)),
    worker: of(SessionService.nameFor("worker", ticket)),
    small: of(SessionService.nameFor("worker", small)),
    triage: of(TRIAGE_SESSION),
  };
}

const S = (name: string) => `<state>/sessions/${name}/settings.json`;
const MANAGER = "klyro-manager-o-r-1-eff432";
const WORKER = "klyro-worker-o-r-12-58f7d7";
const SMALL = "klyro-worker-o-r-13-9a7791";

/** Recorded from src/sessions/service.ts before the change, with OLD_KEYS. */
const GOLDEN = {
  manager: ["/opt/claude", "--name", MANAGER, "--model", "opus", "--effort", "high", "--permission-mode", "auto", "--settings", S(MANAGER), "--", "You are the Klyro manager for the track o/r#1. Load the klyro:manager skill and follow it."],
  worker: ["/opt/claude", "--name", WORKER, "--model", "sonnet", "--effort", "medium", "--permission-mode", "auto", "--settings", S(WORKER), "--", "go"],
  small: ["/opt/claude", "--name", SMALL, "--model", "haiku", "--effort", "low", "--permission-mode", "auto", "--settings", S(SMALL), "--", "go"],
  triage: ["/opt/claude", "--name", "klyro-triage", "--model", "opus", "--effort", "high", "--permission-mode", "auto", "--settings", S("klyro-triage"), "--", "triage now"],
};

/** Recorded the same way with the roles only: the built-in command, no permission mode, and the plugin on. */
const GOLDEN_DEFAULTS = {
  manager: ["claude", "--name", MANAGER, "--model", "opus", "--effort", "high", "--plugin-dir", "/opt/klyro/plugin", "--settings", S(MANAGER), "--", "You are the Klyro manager for the track o/r#1. Load the klyro:manager skill and follow it."],
  worker: ["claude", "--name", WORKER, "--model", "sonnet", "--effort", "medium", "--plugin-dir", "/opt/klyro/plugin", "--settings", S(WORKER), "--", "go"],
  small: ["claude", "--name", SMALL, "--model", "haiku", "--effort", "low", "--plugin-dir", "/opt/klyro/plugin", "--settings", S(SMALL), "--", "go"],
  triage: ["claude", "--name", "klyro-triage", "--model", "opus", "--effort", "high", "--plugin-dir", "/opt/klyro/plugin", "--settings", S("klyro-triage"), "--", "triage now"],
};

describe("session argv across the runtime seam", () => {
  it("gives the golden argv for the old sessions.* keys", async () => {
    expect(await argvs(OLD_KEYS)).toEqual(GOLDEN);
  });

  it("gives the same argv for the same values under runtimes.claude-code", async () => {
    expect(await argvs(NEW_KEYS)).toEqual(GOLDEN);
  });

  it("gives the built-in command, no permission mode and the plugin when neither is set", async () => {
    expect(await argvs({ sessions: ROLES })).toEqual(GOLDEN_DEFAULTS);
  });
});
