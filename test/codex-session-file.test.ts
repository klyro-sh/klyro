import { chmod, lstat, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { parseTicketRef } from "../src/refs.js";
import { codexLaunchArgs } from "../src/runtimes/codex/argv.js";
import { codexRuntime } from "../src/runtimes/codex/index.js";
import { codexSessionEnv, prepareCodexSession } from "../src/runtimes/codex/session-file.js";
import { sessionProfile } from "../src/runtimes/codex/session-profile.js";
import { renderCodexSessionSettings } from "../src/runtimes/codex/session-settings.js";
import type { SessionPrepareInput } from "../src/runtimes/types.js";
import { activityFile } from "../src/sessions/activity.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { RESTORE_PROMPT, SessionRestore } from "../src/sessions/restore.js";
import { buildSecurityPolicy, ownMcpAddresses, settingsFile } from "../src/sessions/sandbox.js";
import { launchRecordFile, SessionService, type TmuxHost } from "../src/sessions/service.js";
import type { NewSessionOptions } from "../src/sessions/tmux.js";
import { FakeClock, tempDir } from "./helpers.js";
import { readToml } from "./toml.js";

/** What a session on Codex reads at its start (klyro-sh/klyro#630). Codex is not installed: only texts and files are looked at. */

/** Every path the code opens, so a test can show that the sign-in is not one, and paths that cannot be removed. */
const files = vi.hoisted(() => ({ opened: [] as string[], stuck: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const mocked = {
    ...real,
    open: (...args: Parameters<typeof real.open>) => {
      files.opened.push(String(args[0]));
      return real.open(...args);
    },
    readFile: (...args: Parameters<typeof real.readFile>) => {
      files.opened.push(String(args[0]));
      return real.readFile(...args);
    },
    rm: async (...args: Parameters<typeof real.rm>) => {
      if (String(args[0]) === files.stuck) throw Object.assign(new Error("EPERM: made up"), { code: "EPERM" });
      return real.rm(...args);
    },
  };
  return { ...mocked, default: mocked };
});

const ID = "klyro-0123456789abcdef";
const OLD = "klyro-00000000000000aa";
const PLUGIN_BIN = join(import.meta.dirname, "..", "plugin", "bin");
const SECRET = "made-up-content";

let base: string;
let state: string;
let home: string;
let worktree: string;
let clone: string;
let gitDir: string;
let codexHome: string;

/** A file with the folders above it. */
async function put(path: string, text = ""): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

/** A state folder with one clone and one worktree, as git leaves them, and the sign-in. */
async function layOut(): Promise<void> {
  state = join(base, "state");
  home = join(base, "home");
  worktree = join(state, "worktrees", "octo", "app", "12");
  clone = join(state, "repos", "octo", "app");
  gitDir = join(clone, ".git", "worktrees", "12");
  codexHome = join(state, "codex-home");
  await mkdir(home, { recursive: true });
  await put(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  await put(join(gitDir, "HEAD"), "ref: refs/heads/klyro/12\n");
  await put(join(gitDir, "gitdir"), `${join(worktree, ".git")}\n`);
  await put(join(codexHome, "auth.json"), SECRET);
}

beforeEach(async () => {
  base = await realpath(await tempDir());
  await layOut();
  files.opened = [];
  files.stuck = "";
});

const policy = (over: Partial<Parameters<typeof buildSecurityPolicy>[0]> = {}) =>
  renderCodexSessionSettings(buildSecurityPolicy({
    role: "worker", stateDir: state, configDir: join(base, "config"), sandbox: true, failIfUnavailable: true, allowDomains: [], writable: [],
    autoCompactPercent: null, remoteControl: "owner", ownMcpAddresses: ownMcpAddresses(6767), ...over,
  }));

const argv = (id = ID) =>
  codexLaunchArgs("codex", { name: "klyro-worker-octo-app-12", model: null, effort: null, settingsFile: "/s.json", pluginDir: null, appendSystemPrompt: null }, id);

const prepare = (over: Partial<SessionPrepareInput> = {}, command = "codex") =>
  prepareCodexSession(command, { argv: argv(), role: "worker", cwd: worktree, settings: policy(), stateDir: state, home, path: "/opt/bin:/bin", node: undefined, bin: undefined, ...over });

const written = (id = ID) => readFile(join(codexHome, `${id}.config.toml`), "utf8");
const configs = async () => (await readdir(codexHome).catch(() => [])).filter((name) => /^klyro-/.test(name)).sort();

describe("the settings file", () => {
  it("is the fixture's, owner-only, and the same again for the same command line", async () => {
    const fixture = await readFile(join(import.meta.dirname, "fixtures", "codex", "session-file-0.180.0.config.toml"), "utf8");
    expect(await prepare()).toEqual({ warnings: [] });
    const text = await written();
    expect(text.replaceAll(PLUGIN_BIN, "<plugin>/bin").replaceAll(base, "<base>")).toBe(fixture);
    expect((await lstat(join(codexHome, `${ID}.config.toml`))).mode & 0o777).toBe(0o600);
    await writeFile(join(codexHome, `${ID}.config.toml`), "changed", { mode: 0o644 });
    await prepare();
    expect(await written()).toBe(text);
    expect((await lstat(join(codexHome, `${ID}.config.toml`))).mode & 0o777).toBe(0o600);
    expect(await configs()).toEqual([`${ID}.config.toml`]);
  });

  it("holds the permission profile's text unchanged, and each key in its table", async () => {
    await prepare();
    const text = await written();
    const place = { home, stateDir: state, realStateDir: state, worktree, clone, gitDir };
    expect(text).toContain(sessionProfile(policy(), place, { name: ID }).text);
    const tables = readToml(text);
    expect(Object.fromEntries(tables.get("") ?? [])).toEqual({
      project_doc_fallback_filenames: ["CLAUDE.md"],
      "tui.resume_cwd": "current", "tui.notifications": false, "tui.animations": false, "tui.show_tooltips": false, "tui.auto_recap": false, "tui.recap_2026_seen": true,
      "notice.hide_rate_limit_model_nudge": true, "notice.hide_gov_cloud_guidance": true,
      default_permissions: ID,
    });
    expect([...(tables.get("features") ?? [])]).toEqual([["network_proxy", true]]);
    expect(Object.fromEntries(tables.get("shell_environment_policy") ?? [])).toEqual({ inherit: "all", ignore_default_excludes: false });
    expect(Object.fromEntries(tables.get("shell_environment_policy.set") ?? [])).toEqual({ PATH: `${PLUGIN_BIN}:/opt/bin:/bin` });
  });

  it("names a writable folder that is a link in a warning, and leaves it out", async () => {
    await mkdir(join(base, "elsewhere"));
    await symlink(join(base, "elsewhere"), join(base, "linked"));
    const { warnings } = await prepare({ settings: policy({ writable: [join(base, "linked")] }) });
    expect(warnings).toEqual([`sessions.sandbox.writable: ${join(base, "linked")} is a link or below one, so a session on Codex cannot write there`]);
    expect(await written()).not.toContain(join(base, "linked"));
  });

  it("is written below the state folder's real name when that is behind a link", async () => {
    const given = join(base, "given");
    await symlink(state, given);
    // Git was given the path behind the link, so its record has that one.
    await writeFile(join(gitDir, "gitdir"), `${join(given, "worktrees", "octo", "app", "12", ".git")}\n`);
    await prepare({ stateDir: given, cwd: join(given, "worktrees", "octo", "app", "12"), settings: policy({ stateDir: given, realPaths: { [given]: state } }) });
    expect(readToml(await written()).get(`permissions.${ID}.filesystem`)?.get(gitDir)).toBe("write");
    expect(codexSessionEnv(given)).toEqual({ CODEX_HOME: codexHome });
  });
});

it("sessionEnv names the same folder before and after it is there", async () => {
  const fresh = join(base, "fresh");
  const before = codexSessionEnv(fresh);
  expect(before).toEqual({ CODEX_HOME: join(fresh, "codex-home") });
  await mkdir(join(fresh, "codex-home"), { recursive: true });
  expect(codexSessionEnv(fresh)).toEqual(before);
});

describe("it refuses, and writes no settings file, for", () => {
  async function refusal(over: Partial<SessionPrepareInput> = {}, command?: string): Promise<string> {
    const error: unknown = await prepare(over, command).then(() => expect.fail("it was not refused"), (e: unknown) => e);
    expect(await configs()).toEqual([]);
    const { message } = error as Error;
    expect(message).not.toContain(SECRET);
    expect(files.opened.filter((path) => path.includes("auth.json"))).toEqual([]);
    return message;
  }

  it("a manager, the triage and settings without a sandbox", async () => {
    const text = "needs `sessions.sandbox.enabled` and a worker's sandbox";
    for (const role of ["manager", "triage"] as const) {
      expect(await refusal({ role, settings: policy({ role, sandbox: false }) })).toContain(text);
      expect(await refusal({ role }), `${role} with a worker's settings`).toContain(text);
    }
    expect(await refusal({ settings: policy({ sandbox: false }) })).toContain(text);
  });

  it("settings or a command line Klyro did not make", async () => {
    expect(await refusal({ settings: { ...policy(), more: SECRET } })).toContain("settings file is not one Klyro writes for Codex");
    expect(await refusal({ argv: argv().with(4, "on-request") })).toContain("command line is not one Klyro builds for Codex");
  });

  it.each<[string, () => Promise<unknown>]>([
    ["a folder", () => mkdir(join(worktree, ".git"))],
    ["a link", async () => symlink(await put(join(base, "pointer"), `gitdir: ${gitDir}\n`), join(worktree, ".git"))],
    ["missing", async () => undefined],
    ["larger than 4 KiB", () => writeFile(join(worktree, ".git"), `gitdir: ${gitDir}${"\n".repeat(4096)}`)],
    ["without a gitdir line", () => writeFile(join(worktree, ".git"), `${SECRET}\n`)],
    ["of two lines", () => writeFile(join(worktree, ".git"), `gitdir: ${gitDir}\ngitdir: /${SECRET}\n`)],
    ["one that names another clone", async () => writeFile(join(worktree, ".git"), `gitdir: ${dirname(await put(join(state, "repos", "octo", SECRET, ".git", "worktrees", "12", "HEAD")))}\n`)],
    ["one that names another worktree's folder in the same clone", async () => {
      const sibling = join(dirname(gitDir), "13");
      await put(join(sibling, "gitdir"), `${join(dirname(worktree), "13", ".git")}\n`);
      await writeFile(join(worktree, ".git"), `gitdir: ${sibling}\n`);
    }],
    ["one whose folder has no record of a worktree", async () => {
      await writeFile(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
      await rm(join(gitDir, "gitdir"));
    }],
    ["one whose folder's record is a link", async () => {
      await writeFile(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
      await rm(join(gitDir, "gitdir"));
      await symlink(await put(join(base, "record"), `${join(worktree, ".git")}\n`), join(gitDir, "gitdir"));
    }],
    ["one that names a folder that is not there", () => writeFile(join(worktree, ".git"), `gitdir: ${join(dirname(gitDir), SECRET)}\n`)],
    ["one that leaves the worktrees folder", () => writeFile(join(worktree, ".git"), `gitdir: ${dirname(gitDir)}/..\n`)],
  ])("a .git that is %s", async (_what, make) => {
    await rm(join(worktree, ".git"));
    await make();
    expect(await refusal()).toContain(`${join(worktree, ".git")} is not the file git makes for a worktree of Klyro's clone`);
  });

  it("a missing PATH, before it changes the home folder", async () => {
    for (const path of [undefined, ""]) expect(await refusal({ path })).toContain("no PATH");
    expect(await readdir(codexHome)).toEqual(["auth.json"]);
  });

  describe.each([["the worktree", () => worktree], ["the clone", () => clone]] as const)("a Codex configuration in %s:", (_where, folder) => {
    it.each(["config.toml", "hooks.json", "rules", "agents"])(".codex/%s as a file, a folder and a link that leads nowhere", async (name) => {
      const path = join(folder(), ".codex", name);
      for (const make of [() => put(path, SECRET), () => mkdir(path, { recursive: true }), () => symlink(join(base, "nowhere"), path)]) {
        await make();
        const text = await refusal();
        expect(text).toContain("A repository with a Codex configuration of its own cannot run on Codex yet");
        expect(text).toContain(path);
        await rm(path, { recursive: true });
      }
      await prepare();
      expect(await configs()).toEqual([`${ID}.config.toml`]);
    });

    it("one that cannot be looked up", async () => {
      const closed = join(folder(), ".codex");
      await mkdir(closed, { mode: 0o000 });
      try {
        expect(await refusal()).toContain(`${join(closed, "config.toml")} is there (EACCES)`);
      } finally {
        await chmod(closed, 0o700);
      }
    });
  });

  it("a missing sign-in, with the command that makes it", async () => {
    await rm(join(codexHome, "auth.json"));
    expect(await refusal()).toContain(`\`CODEX_HOME=${codexHome} codex login\``);
    expect(await refusal({}, "/opt/my tools/codex")).toContain(`\`CODEX_HOME=${codexHome} '/opt/my tools/codex' login\``);
  });
});

it("never opens the sign-in", async () => {
  await prepare();
  expect(files.opened).toContain(join(worktree, ".git"));
  expect(files.opened.filter((path) => path.includes("auth.json"))).toEqual([]);
});

describe("the files of earlier launches", () => {
  const LIVE = "klyro-00000000000000bb";
  const record = (session: string, text: string) => put(join(state, "sessions", session, "launch.json"), text);
  beforeEach(async () => {
    for (const name of [`${OLD}.config.toml`, `${LIVE}.config.toml`, "klyro-x.config.toml", "other.config.toml"]) await put(join(codexHome, name));
    await record("live", JSON.stringify({ version: 1, argv: argv(LIVE) }));
    await record("claude", JSON.stringify({ version: 1, argv: ["claude", "--name", "x"] }));
    await put(join(state, "sessions", "credential-files.json"), "[]");
    await mkdir(join(state, "sessions", "no-record"));
  });
  const all = [`${OLD}.config.toml`, `${LIVE}.config.toml`, `${ID}.config.toml`, "klyro-x.config.toml"].sort();

  it("go, but for one a launch record names, and files of another name stay", async () => {
    expect(await prepare()).toEqual({ warnings: [] });
    expect((await readdir(codexHome)).sort()).toEqual(["auth.json", "config.toml", "other.config.toml", ...all.filter((name) => !name.startsWith(OLD))].sort());
  });

  it.each<[string, () => Promise<unknown>]>([
    ["is no JSON", () => record("broken", SECRET)],
    ["holds no command line", () => record("broken", "{}")],
    ["cannot be read", () => mkdir(join(state, "sessions", "broken", "launch.json"), { recursive: true })],
  ])("all stay when a launch record %s, and a warning names it", async (_what, make) => {
    await make();
    const { warnings } = await prepare();
    expect(warnings).toEqual([`Klyro cannot read ${join(state, "sessions", "broken", "launch.json")}, so it left the settings files of earlier Codex sessions in ${codexHome}`]);
    expect(await configs()).toEqual(all);
  });

  it("give a warning that shows a control character in a path as text", async () => {
    await record("bro\u001bken", SECRET);
    const { warnings } = await prepare();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(join("sessions", "bro\\u001bken", "launch.json"));
  });

  it("give a warning when one cannot be removed, and the start goes on", async () => {
    files.stuck = join(codexHome, `${OLD}.config.toml`);
    expect(await prepare()).toEqual({ warnings: [`Klyro could not remove ${files.stuck}, the settings file of an earlier Codex session (EPERM)`] });
    expect(await configs()).toEqual(all);
  });
});

it("a worker starts and is restored through the session service, with the capability gate passed by hand", async () => {
  const ticket = parseTicketRef("octo/app#12");
  const name = SessionService.nameFor("worker", ticket);
  const codex = codexRuntime("cx", { command: "codex" });
  const runtime = { ...codex, capabilities: new Set([...codex.capabilities, "pre-tool-hook" as const]) };
  const started: NewSessionOptions[] = [];
  let live: { name: string; alive: boolean; createdAt: string }[] = [];
  const tmux: TmuxHost = {
    newSession: async (options) => {
      started.push(options);
      live = [{ name: options.name, alive: true, createdAt: "" }];
    },
    list: async () => live,
    send: async () => {},
    capture: async () => "",
    kill: async () => live.splice(0).length > 0,
    attachCommand: () => [],
  };
  const clock = new FakeClock();
  const registry = new SessionRegistry(join(state, "sessions.json"));
  const warned: string[] = [];
  const service = new SessionService({
    tmux,
    workspaces: { ensureWorktree: async () => ({ repoDir: clone, path: worktree, branch: "klyro/12" }), removeWorktree: async () => {} },
    registry,
    config: parseConfig({ runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx", effort: "xhigh" } } }),
    stateDir: state,
    clock,
    env: { PATH: "/opt/bin:/bin", KLYRO_STATE_DIR: state },
    home,
    warn: (message) => void warned.push(message),
    resolveRuntime: () => runtime,
    sandbox: { configDir: join(base, "config"), support: async () => ({ ok: true, detail: "ok" }) },
  });
  await service.startWorker(ticket, { prompt: "-go" });

  const [first] = started;
  const id = first?.command[first.command.indexOf("--profile") + 1] ?? "";
  const launch = codexLaunchArgs("codex", { name, model: null, effort: "xhigh", settingsFile: settingsFile(state, name), pluginDir: null, appendSystemPrompt: null }, id);
  expect(first).toMatchObject({ cwd: worktree, command: [...launch, "--", "-go"], env: { CODEX_HOME: codexHome, KLYRO_SESSION: name } });
  expect(JSON.parse(await readFile(launchRecordFile(state, name), "utf8"))).toMatchObject({ runtime: "cx", argv: launch });
  const text = await written(id);
  expect(readToml(text).get("")?.get("default_permissions")).toBe(id);

  // The session is gone, and its settings file was changed meanwhile.
  live = [];
  await writeFile(join(codexHome, `${id}.config.toml`), "changed");
  const conversation = "01990000-0000-7000-8000-00000000000a";
  const rollout = await put(
    join(codexHome, "sessions", "2026", "12", "10", `rollout-2026-12-10T12-00-00-${conversation}.jsonl`),
    `${JSON.stringify({ timestamp: "2026-12-10T12:00:00.000Z", type: "session_meta", payload: { session_id: conversation, id: conversation, cwd: worktree } })}\n`,
  );
  await put(activityFile(state, name), JSON.stringify({ at: new Date(clock.now()).toISOString(), event: "stop", transcriptPath: rollout }));
  const restore = new SessionRestore({ sessions: service, tracks: () => Promise.reject(new Error("no track is read here")), clock });
  const record = (await registry.get(name)) ?? expect.fail("no registry record");
  const again = await restore.resumeStart(record);
  if (!("start" in again)) return expect.fail(again.fail);
  expect(await service.resume(name, record.startedAt, again.start)).toMatchObject({ kind: "started" });
  expect(started[1]).toMatchObject({
    cwd: worktree,
    command: ["codex", "resume", ...launch.slice(1), conversation, "--", RESTORE_PROMPT.worker],
    env: { CODEX_HOME: codexHome },
  });
  expect(await written(id)).toBe(text);
  expect(await configs()).toEqual([`${id}.config.toml`]);
  expect(warned).toEqual([]);
});
