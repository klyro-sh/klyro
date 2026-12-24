import { mkdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { runGuardHook } from "../src/plugin/guard-hook.js";
import { parseTicketRef } from "../src/refs.js";
import { codexHomeProblem } from "../src/runtimes/codex/sandbox.js";
import { credentialFilesFile } from "../src/paths.js";
import { credentialFiles, namedFolderProblem, recordCredentialFiles, unrecordedCredentialFiles } from "../src/sessions/credential-files.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { settingsFile } from "../src/sessions/sandbox.js";
import { type SessionServiceDeps, SessionService, sessionSettingsJson } from "../src/sessions/service.js";
import type { TmuxSession } from "../src/sessions/tmux.js";
import { FakeClock, tempDir } from "./helpers.js";

/** The credential files a variable names, such as `$CODEX_HOME/auth.json`, from the environment that names them to each check that denies them. */

let stateDir: string;
/** A Codex home behind a symlink, and its real folder. */
let link: string;
let real: string;

beforeEach(async () => {
  const base = await realpath(await tempDir());
  stateDir = join(base, "state");
  real = join(base, "real");
  link = join(base, "link");
  await mkdir(real);
  await symlink(real, link, "dir");
});

const both = () => [join(link, "auth.json"), join(real, "auth.json")];

describe("the record of credential files", () => {
  it("keeps every file an environment named, by its given and its real path, for a reader without the variable", async () => {
    await recordCredentialFiles(stateDir, { CODEX_HOME: `${link}/` });
    await recordCredentialFiles(stateDir, { CODEX_HOME: "/klyro-test/codex" });
    await recordCredentialFiles(stateDir, {});
    expect(credentialFiles(stateDir)).toEqual([...both(), "/klyro-test/codex/auth.json"]);
    expect((await stat(credentialFilesFile(stateDir))).mode & 0o777).toBe(0o600);
  });

  it("takes both of two environments recorded at once", async () => {
    await Promise.all(["/klyro-test/a", "/klyro-test/b"].map((folder) => recordCredentialFiles(stateDir, { CODEX_HOME: folder })));
    expect(credentialFiles(stateDir).sort()).toEqual(["/klyro-test/a/auth.json", "/klyro-test/b/auth.json"]);
  });

  it.each([undefined, "", "codex", "../codex", "/klyro-test/[a]"])("writes nothing for CODEX_HOME %s", async (folder) => {
    await recordCredentialFiles(stateDir, { CODEX_HOME: folder });
    await expect(stat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(credentialFiles(stateDir, { CODEX_HOME: folder })).toEqual([]);
  });

  it.each([
    [undefined, undefined, []],
    ["", undefined, []],
    ["codex", "CODEX_HOME is a relative path", []],
    ["/klyro-test/codex", undefined, ["/klyro-test/codex/auth.json"]],
    ["/klyro-test/*", "CODEX_HOME holds a character that deny rules read as a pattern", []],
  ])("goes by one rule for CODEX_HOME %s, in doctor's text and in the files it denies", (folder, problem, files) => {
    expect(codexHomeProblem({ CODEX_HOME: folder })).toBe(problem);
    expect(namedFolderProblem("CODEX_HOME", folder)).toBe(problem);
    expect(credentialFiles(stateDir, { CODEX_HOME: folder })).toEqual(files);
  });

  it("is never read as empty when it is damaged", async () => {
    await mkdir(join(stateDir, "sessions"), { recursive: true });
    for (const text of ["", "{}", '["auth.json"]', "[1]"]) {
      await writeFile(credentialFilesFile(stateDir), text);
      expect(() => credentialFiles(stateDir), text).toThrow(/is not a list of credential files/);
      expect(() => unrecordedCredentialFiles(stateDir, {}), text).toThrow(/is not a list of credential files/);
    }
  });
});

describe("a session", () => {
  const deps = (env: Record<string, string>, config: unknown = {}): SessionServiceDeps => {
    const sessions = new Map<string, TmuxSession>();
    return {
      tmux: {
        newSession: async ({ name }) => void sessions.set(name, { name, alive: true, createdAt: "" }),
        list: async () => [...sessions.values()],
        send: async () => {},
        capture: async () => "",
        kill: async (name) => sessions.delete(name),
        attachCommand: (name) => ["tmux", "attach", name],
      },
      workspaces: { ensureWorktree: async () => ({ repoDir: real, path: real, branch: "klyro/2" }), removeWorktree: async () => {} },
      registry: new SessionRegistry(join(stateDir, "sessions.json")),
      config: parseConfig(config),
      stateDir,
      clock: new FakeClock(),
      env,
      sandbox: { configDir: "/klyro-test/config", support: async () => ({ ok: true, detail: "ok" }) },
    };
  };
  const denied = (settings: Record<string, unknown>) => (settings.permissions as { deny: string[] }).deny;
  const rules = () => both().flatMap((path) => [`Read(/${path})`, `Edit(/${path})`]);

  it.each(["manager", "worker", "triage"] as const)("is denied the file to read and to edit, as a %s, also when a job without the variable starts it", async (role) => {
    const before = await sessionSettingsJson(deps({}), "s", role);
    expect(denied(before).filter((rule) => rule.includes(real) || rule.includes(link))).toEqual([]);
    const named = await sessionSettingsJson(deps({ CODEX_HOME: link }), "s", role);
    expect(denied(named)).toEqual(expect.arrayContaining(rules()));
    // Nothing else changes: the worker's sandbox takes its denied reads from these rules.
    expect({ ...named, permissions: { ...(named.permissions as object), deny: denied(named).filter((rule) => !rules().includes(rule)) } }).toEqual(before);
    await recordCredentialFiles(stateDir, { CODEX_HOME: link });
    expect(await sessionSettingsJson(deps({}), "s", role)).toEqual(named);
  });

  it("records the file when it starts, with the deny rules on or off", async () => {
    const svc = new SessionService(deps({ CODEX_HOME: link }));
    const { record } = await svc.startWorker(parseTicketRef("o/r#2"));
    expect(denied(JSON.parse(await readFile(settingsFile(stateDir, record.name), "utf8")) as Record<string, unknown>)).toEqual(expect.arrayContaining(rules()));
    expect(credentialFiles(stateDir)).toEqual(both());
    const off = new SessionService(deps({ CODEX_HOME: "/klyro-test/off" }, { sessions: { sandbox: { enabled: false } } }));
    await off.startWorker(parseTicketRef("o/r#3"));
    expect(credentialFiles(stateDir)).toContain("/klyro-test/off/auth.json");
  });
});

describe("the guard", () => {
  const run = (hook: string, tool_name: string, tool_input: object, env: Record<string, string> = {}) =>
    runGuardHook(hook, { KLYRO_ROLE: "worker", KLYRO_ROOT: real, HOME: "/klyro-test/home", ...env }, JSON.stringify({ tool_name, tool_input, cwd: real }), stateDir, "/klyro-test/config");

  it("refuses the file by either name, a relative one and a link to it, whatever the variable says", async () => {
    const other = join(stateDir, "..", "other");
    await symlink(real, other, "dir");
    await writeFile(join(real, "auth.json"), "{}");
    const paths = [...both(), "auth.json", "./auth.json", join(other, "auth.json")];
    for (const path of paths) expect(await run("guard-file", "Read", { file_path: path }), path).toBe("");
    await recordCredentialFiles(stateDir, { CODEX_HOME: link });
    for (const env of [{}, { CODEX_HOME: "/klyro-test/other" }] as Record<string, string>[]) {
      for (const path of paths) {
        expect(await run("guard-file", "Read", { file_path: path }, env), path).toContain("never read or copy credentials");
        expect(await run("guard-file", "Write", { file_path: path }, env), path).toContain("never read or copy credentials");
        expect(await run("guard-bash", "Bash", { command: `cat ${path}` }, env), path).toContain("never read or copy credentials");
      }
    }
    expect(await run("guard-helper", "Read", { file_path: "auth.json" })).toContain("never read or copy credentials");
  });

  it("leaves every other file alone, a repo's own auth.json among them", async () => {
    await recordCredentialFiles(stateDir, { CODEX_HOME: "/klyro-test/codex" });
    await writeFile(join(real, "auth.json"), "{}");
    for (const path of ["auth.json", join(real, "auth.json"), "src/auth.json", "/klyro-test/codex/config.toml"]) expect(await run("guard-file", "Read", { file_path: path }), path).toBe("");
  });

  it("with a damaged record keeps its other rules, and the helper's guard refuses", async () => {
    await mkdir(join(stateDir, "sessions"), { recursive: true });
    await writeFile(credentialFilesFile(stateDir), "{}");
    expect(await run("guard-file", "Read", { file_path: "/klyro-test/home/.ssh/id" })).toContain("never read or copy credentials");
    expect(await run("guard-file", "Read", { file_path: "a.ts" })).toBe("");
    expect(await run("guard-helper", "Read", { file_path: "a.ts" })).toContain("could not be checked");
  });
});
