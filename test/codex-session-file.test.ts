import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { parseTicketRef } from "../src/refs.js";
import { routedHelpersBlock } from "../src/roles.js";
import { READ_ONLY_HELPERS } from "../src/runtimes/catalog.js";
import { codexLaunchArgs } from "../src/runtimes/codex/argv.js";
import { codexRuntime } from "../src/runtimes/codex/index.js";
import { codexSessionEnv, prepareCodexSession } from "../src/runtimes/codex/session-file.js";
import { hookIdentity, trustedHash } from "../src/runtimes/codex/session-hooks.js";
import { sessionProfile } from "../src/runtimes/codex/session-profile.js";
import { renderCodexSessionSettings } from "../src/runtimes/codex/session-settings.js";
import type { SessionPrepareInput } from "../src/runtimes/types.js";
import { activityFile } from "../src/sessions/activity.js";
import { type Canary, canaryPrompt, canaryRecordFile } from "../src/sessions/canary.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { RESTORE_PROMPT, SessionRestore } from "../src/sessions/restore.js";
import { buildSecurityPolicy, ownMcpAddresses, settingsFile } from "../src/sessions/sandbox.js";
import { launchRecordFile, SessionService, type TmuxHost } from "../src/sessions/service.js";
import type { NewSessionOptions } from "../src/sessions/tmux.js";
import { FakeClock, tempDir } from "./helpers.js";
import { readToml, type TomlValue } from "./toml.js";

/** What a session on Codex reads at its start (klyro-sh/klyro#630). Codex is not installed: only texts and files are looked at. */

/** Every path the code opens, so a test can show that the sign-in is not one, paths that cannot be removed, and one whose look-up fails after some that work. */
const files = vi.hoisted(() => ({ opened: [] as string[], stuck: "", closed: { path: "", after: 0 } }));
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
    lstat: async (...args: Parameters<typeof real.lstat>) => {
      if (String(args[0]) === files.closed.path && files.closed.after-- <= 0) throw Object.assign(new Error("EACCES: made up"), { code: "EACCES" });
      return real.lstat(...args);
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
const NODE = "/opt/node";
const BIN = "/opt/klyro/dist/bin.js";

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
  files.closed = { path: "", after: 0 };
});

const policy = (over: Partial<Parameters<typeof buildSecurityPolicy>[0]> = {}) =>
  renderCodexSessionSettings(buildSecurityPolicy({
    role: "worker", stateDir: state, configDir: join(base, "config"), sandbox: true, failIfUnavailable: true, allowDomains: [], writable: [],
    autoCompactPercent: null, remoteControl: "owner", ownMcpAddresses: ownMcpAddresses(6767), ...over,
  }));

const argv = (id = ID) =>
  codexLaunchArgs("codex", { name: "klyro-worker-octo-app-12", model: null, effort: null, settingsFile: "/s.json", pluginDir: null, appendSystemPrompt: null, confined: false }, { id });

const prepare = (over: Partial<SessionPrepareInput> = {}, command = "codex") =>
  prepareCodexSession(command, { argv: argv(), role: "worker", cwd: worktree, settings: policy(), stateDir: state, home, path: "/opt/bin:/bin", node: NODE, bin: BIN, ...over });

const written = (id = ID) => readFile(join(codexHome, `${id}.config.toml`), "utf8");
const configs = async () => (await readdir(codexHome).catch(() => [])).filter((name) => /^klyro-/.test(name)).sort();

/** The events of the hooks, as the file and as a trust key names them, in the file's order. */
const EVENTS = { PreToolUse: "pre_tool_use", SessionStart: "session_start", UserPromptSubmit: "user_prompt_submit", Stop: "stop", SessionEnd: "session_end" };

/** The one hook of each event in a settings file's text. */
function hooksIn(text: string): Record<string, { type: string; command: string; timeout: number; onFailure?: "block"; additionalContextLimit?: number }> {
  const groups = Object.entries(Object.fromEntries(readToml(text).get("hooks") ?? [])) as [string, TomlValue][];
  return Object.fromEntries(groups.map(([event, value]) => {
    const [group, ...others] = value as unknown as { hooks: { type: string; command: string; timeout: number }[] }[];
    expect(others).toEqual([]);
    expect(Object.keys(group ?? {}), event).toEqual(["hooks"]);
    expect(group?.hooks, event).toHaveLength(1);
    return [event, group!.hooks[0]!];
  }));
}

/** Codex's rules for the trust of the hooks in a settings file at `file`. */
function expectTrust(text: string, file: string): void {
  const hooks = hooksIn(text);
  const trust = Object.fromEntries(readToml(text).get("hooks.state") ?? []);
  expect(Object.keys(hooks)).toEqual(Object.keys(EVENTS));
  expect(trust).toEqual(Object.fromEntries(Object.entries(EVENTS).map(([event, label]) => [`${JSON.stringify(`${file}:${label}:0:0`)}.trusted_hash`, trustedHash(hookIdentity(label, hooks[event]!))])));
}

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

  it("registers five hooks and trusts exactly these", async () => {
    await prepare();
    const text = await written();
    const command = (name: string) => `'${NODE}' '${BIN}' hook ${name} --runtime codex`;
    expect(hooksIn(text)).toEqual({
      PreToolUse: { type: "command", command: command("guard-tool"), timeout: 30, onFailure: "block" },
      SessionStart: { type: "command", command: command("session-start"), timeout: 30, onFailure: "block", additionalContextLimit: 0 },
      UserPromptSubmit: { type: "command", command: command("prompt"), timeout: 30 },
      Stop: { type: "command", command: command("stop"), timeout: 30 },
      SessionEnd: { type: "command", command: command("session-end"), timeout: 3 },
    });
    expectTrust(text, join(codexHome, `${ID}.config.toml`));
    expect(text.match(/trusted_hash/g)).toHaveLength(5);
    expect([...readToml(text).keys()].slice(-3)).toEqual(["hooks", "hooks.state", "mcp_servers.klyro"]);
  });

  it("registers one server, with one tool", async () => {
    await prepare();
    expect(Object.fromEntries(readToml(await written()).get("mcp_servers.klyro") ?? [])).toEqual({
      command: NODE, args: [BIN, "outside-commands"], env_vars: ["KLYRO_SESSION", "KLYRO_ROLE", "KLYRO_REF", "KLYRO_ROOT", "KLYRO_TRACK", "KLYRO_NODE"],
      required: true, startup_timeout_sec: 30, enabled_tools: ["run"], default_tools_approval_mode: "approve", tool_timeout_sec: 43_200,
    });
  });

  it("gives a shell Klyro's own program and arguments, whatever their paths hold", async () => {
    // A real /bin/sh on purpose: only it says how the quoting is read.
    const node = await put(join(base, "it's a \"$HOME\" `node`; exit"), '#!/bin/sh\nprintf "%s\\n" "$0" "$@"\n');
    await chmod(node, 0o700);
    const bin = join(base, "kly'ro $(x)", "bin.js");
    await prepare({ node, bin });
    const text = await written();
    const { PreToolUse } = hooksIn(text);
    expect(execFileSync("/bin/sh", ["-c", PreToolUse?.command ?? ""], { encoding: "utf8" })).toBe([node, bin, "hook", "guard-tool", "--runtime", "codex", ""].join("\n"));
    expect(readToml(text).get("mcp_servers.klyro")?.get("command")).toBe(node);
    expectTrust(text, join(codexHome, `${ID}.config.toml`));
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
    // `codexHome` is below the real name, not the given one.
    expectTrust(await written(), join(codexHome, `${ID}.config.toml`));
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

  it.each(["node", "bin"] as const)("a missing path of Klyro's own %s, without which no guard would run", async (name) => {
    for (const path of [undefined, ""]) expect(await refusal({ [name]: path })).toContain("would run without its guard");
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

  it("a sign-in it cannot look up, with the code", async () => {
    // The preparation looks at the file first, so only the second look fails.
    files.closed = { path: join(codexHome, "auth.json"), after: 1 };
    expect(await refusal()).toBe("Klyro could not tell whether its Codex sessions are signed in (EACCES), so it did not start the session");
  });
});

describe("with a local model", () => {
  const localModel = { baseUrl: "http://127.0.0.1:11434/v1", model: "tiny", contextTokens: 65_536 };
  const desk = codexRuntime("desk", { command: "codex", localModel });
  const start = () =>
    desk.prepareSession!({
      argv: desk.launchArgs({ name: "klyro-worker-octo-app-12", model: null, effort: null, settingsFile: "/s.json", pluginDir: null, appendSystemPrompt: null, confined: false }),
      role: "worker", cwd: worktree, settings: policy(), stateDir: state, home, path: "/opt/bin:/bin", node: NODE, bin: BIN,
    });

  it("prepares a session without a sign-in, and the server's address is not in its file", async () => {
    await rm(join(codexHome, "auth.json"));
    expect(await start()).toEqual({ warnings: [] });
    const [file = "", ...others] = await configs();
    expect(others).toEqual([]);
    const text = await readFile(join(codexHome, file), "utf8");
    await put(join(codexHome, "auth.json"), SECRET);
    await prepare();
    expect(text.replaceAll(file.replace(".config.toml", ""), ID).replace(/trusted_hash = .*/g, "")).toBe((await written()).replace(/trusted_hash = .*/g, ""));
    expect(text).not.toContain("11434");
  });

  it("leaves a sign-in that is there as it is, unopened, and removes .env", async () => {
    const auth = join(codexHome, "auth.json");
    await put(join(codexHome, ".env"), "HTTPS_PROXY=http://proxy.example\n");
    const before = await lstat(auth, { bigint: true });
    await start();
    expect(files.opened.filter((path) => path.includes("auth.json"))).toEqual([]);
    const after = await lstat(auth, { bigint: true });
    expect([after.mtimeNs, after.ctimeNs, after.ino]).toEqual([before.mtimeNs, before.ctimeNs, before.ino]);
    expect(await readFile(auth, "utf8")).toBe(SECRET);
    expect(await readdir(codexHome)).not.toContain(".env");
  });

  it("refuses a repository with a Codex configuration of its own", async () => {
    await put(join(worktree, ".codex", "config.toml"), 'model_provider = "other"');
    await expect(start()).rejects.toThrow("A repository with a Codex configuration of its own cannot run on Codex yet");
    expect(await configs()).toEqual([]);
  });

  it("gives the same variables whatever proxy the process has, and without it only CODEX_HOME", () => {
    const expected = { CODEX_HOME: codexHome, NO_PROXY: "127.0.0.1,::1", no_proxy: "127.0.0.1,::1" };
    expect(desk.sessionEnv!(state)).toEqual(expected);
    try {
      for (const name of ["HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"]) vi.stubEnv(name, "proxy.example");
      expect(desk.sessionEnv!(state)).toEqual(expected);
      expect(codexRuntime("cx", { command: "codex" }).sessionEnv!(state)).toEqual({ CODEX_HOME: codexHome });
    } finally {
      vi.unstubAllEnvs();
    }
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

it("a worker starts and is restored through the session service", async () => {
  const ticket = parseTicketRef("octo/app#12");
  const name = SessionService.nameFor("worker", ticket);
  const runtime = codexRuntime("cx", { command: "codex" });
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
    config: parseConfig({ runtimes: { cx: { kind: "codex" } }, sessions: { worker: { runtime: "cx", effort: "xhigh", allowPreviewRuntime: true } } }),
    stateDir: state,
    clock,
    env: { PATH: "/opt/bin:/bin", KLYRO_STATE_DIR: state },
    home,
    node: NODE,
    roles: { configDir: join(base, "config"), bin: BIN },
    warn: (message) => void warned.push(message),
    resolveRuntime: () => runtime,
    sandbox: { configDir: join(base, "config"), support: async () => ({ ok: true, detail: "ok" }) },
  });
  await service.startWorker(ticket, { prompt: "-go", track: parseTicketRef("octo/app#1") });

  const [first] = started;
  const id = first?.command[first.command.indexOf("--profile") + 1] ?? "";
  const launch = codexLaunchArgs("codex", { name, model: null, effort: "xhigh", settingsFile: settingsFile(state, name), pluginDir: null, appendSystemPrompt: routedHelpersBlock(READ_ONLY_HELPERS, false), confined: false }, { id });
  const canary = async () => JSON.parse(await readFile(canaryRecordFile(state, name), "utf8")) as Canary;
  const held = await canary();
  expect(held).toMatchObject({ state: "pending", prompt: "-go" });
  expect(first).toMatchObject({ cwd: worktree, command: [...launch, "--", canaryPrompt(worktree, held.nonce)], env: { CODEX_HOME: codexHome, KLYRO_SESSION: name } });
  expect(JSON.parse(await readFile(launchRecordFile(state, name), "utf8"))).toMatchObject({ runtime: "cx", argv: launch });
  const text = await written(id);
  expect(readToml(text).get("")?.get("default_permissions")).toBe(id);
  // Every variable this launch sets for Klyro reaches the server, a new one too.
  const own = Object.keys(first?.env ?? {}).filter((variable) => variable.startsWith("KLYRO_"));
  expect(own).toEqual(expect.arrayContaining(["KLYRO_TRACK", "KLYRO_NODE"]));
  expect([...(readToml(text).get("mcp_servers.klyro")?.get("env_vars") as string[])].sort()).toEqual(own.sort());

  // The session is gone after its check passed, and its settings file was changed meanwhile.
  await writeFile(canaryRecordFile(state, name), JSON.stringify({ ...held, state: "passed" }));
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
    command: ["codex", "resume", ...launch.slice(1), conversation, "--", canaryPrompt(worktree, (await canary()).nonce)],
    env: { CODEX_HOME: codexHome },
  });
  expect((await canary()).prompt).toBe(RESTORE_PROMPT.worker);
  expect((await canary()).nonce).not.toBe(held.nonce);
  expect(await written(id)).toBe(text);
  expect(await configs()).toEqual([`${id}.config.toml`]);
  expect(warned).toEqual([]);
});
