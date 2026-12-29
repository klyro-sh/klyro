import { mkdir, readFile, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as profileModule from "../src/runtimes/codex/session-profile.js";
import type { SessionPlace, SessionProfileOptions } from "../src/runtimes/codex/session-profile.js";
import { renderCodexSessionSettings } from "../src/runtimes/codex/session-settings.js";
import type { DenyRule, SecurityPolicy } from "../src/runtimes/types.js";
import { buildSecurityPolicy, CLONE_PROTECTED, DEFAULT_ALLOWED_DOMAINS, DEFAULT_WRITABLE, ownMcpAddresses, type SessionSettingsInput } from "../src/sessions/sandbox.js";
import { tempDir } from "./helpers.js";
import { readToml, type TomlValue } from "./toml.js";

const { sessionProfile } = profileModule;

const HOME = "/home/owner";
const STATE = `${HOME}/.local/state/klyro`;
/** The state folder's name in the config, a link to `STATE`. */
const GIVEN_STATE = "/srv/klyro-state";
const CONFIG = `${HOME}/.config/klyro`;
const CLONE = `${STATE}/repos/octo/app`;
const GIT_DIR = `${CLONE}/.git/worktrees/12`;
const PLACE: SessionPlace = {
  home: HOME,
  stateDir: GIVEN_STATE,
  realStateDir: STATE,
  worktree: `${STATE}/worktrees/octo/app/12`,
  clone: CLONE,
  gitDir: GIT_DIR,
};
const NAME = "klyro-0123456789abcdef";

/** A disk where everything is there but `missing`, and `links` lead elsewhere. */
function disk(links: Readonly<Record<string, string>> = {}, missing: readonly string[] = []) {
  const all: Record<string, string> = { [GIVEN_STATE]: STATE, ...links };
  const below = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);
  const resolve = (path: string): string => {
    const link = Object.keys(all).find((from) => below(path, from));
    if (link !== undefined) return resolve(`${all[link]}${path.slice(link.length)}`);
    if (missing.some((folder) => below(path, folder))) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return path;
  };
  return resolve;
}

const OPTIONS: SessionProfileOptions = { name: NAME, realpath: disk({ [`${HOME}/.ssh`]: "/srv/dotfiles/ssh" }), platform: "linux" };

function policy(over: Partial<SessionSettingsInput> = {}): SecurityPolicy {
  return buildSecurityPolicy({
    role: "worker",
    stateDir: GIVEN_STATE,
    configDir: CONFIG,
    realPaths: { [GIVEN_STATE]: STATE },
    sandbox: true,
    failIfUnavailable: true,
    allowDomains: [],
    writable: [],
    autoCompactPercent: null,
    remoteControl: "owner",
    ownMcpAddresses: ownMcpAddresses(6767),
    ...over,
  });
}

interface Change {
  readonly policy?: SecurityPolicy;
  readonly place?: Partial<SessionPlace>;
  readonly options?: SessionProfileOptions;
}
const profile = (change: Change = {}) =>
  sessionProfile(renderCodexSessionSettings(change.policy ?? policy()), { ...PLACE, ...change.place }, { ...OPTIONS, ...change.options });

const table = (text: string, name: string) => readToml(text).get(name) ?? expect.fail(`no table ${name}`);
const filesOf = (text: string, name = NAME) => table(text, `permissions.${name}.filesystem`);
const entry = (text: string, path: string) => filesOf(text).get(path);

/** What Codex would decide for `path`: the mode of the deepest entry that holds it. */
function decided(files: ReadonlyMap<string, TomlValue>, path: string) {
  const holding = [...files.keys()].filter((known) => path === known || path.startsWith(`${known}/`));
  return files.get(holding.sort((a, b) => b.length - a.length)[0] ?? "");
}

const withRule = (rule: DenyRule): Change => ({ policy: { ...policy(), rules: [...(policy().rules ?? []), rule] } });

describe("the text", () => {
  it("is the fixture's for one worker, and the same each time", async () => {
    const fixture = await readFile(join(import.meta.dirname, "fixtures", "codex", "session-profile-0.180.0.config.toml"), "utf8");
    const made = profile();
    expect(made).toEqual({ name: NAME, text: fixture, leftOut: [] });
    expect(profile()).toEqual(made);
  });

  it("denies the folders with the sessions' proxy tokens, and leaves the certificates to be read", () => {
    const made = profile({ policy: policy({ sessionEnvFolders: ["/srv/claude/session-env"] }) }).text;
    for (const folder of [`${HOME}/.claude/session-env`, "/srv/claude/session-env"]) expect(decided(filesOf(made), `${folder}/s/hook.sh`), folder).toBe("deny");
    expect(decided(filesOf(made), `${STATE}/egress-ca/s/ca.pem`)).toBe("read");
  });

  it("goes by a new name in each call without one", () => {
    const make = () => sessionProfile(renderCodexSessionSettings(policy()), PLACE, { realpath: disk() });
    const [a, b] = [make(), make()];
    expect(a.name).toMatch(/^klyro-[0-9a-f]{16}$/);
    expect(a.name).not.toBe(b.name);
    expect(readToml(a.text).get("")?.get("default_permissions")).toBe(a.name);
    expect(() => profile({ options: { name: 'a"b' } })).toThrow("its name is not a plain word");
  });

  it("holds the network with its feature, and has it off without hosts", () => {
    const on = profile().text;
    expect(table(on, "features")).toEqual(new Map([["network_proxy", true]]));
    expect(table(on, `permissions.${NAME}.network`)).toEqual(
      new Map([["enabled", true], ["allow_local_binding", false], ["allow_upstream_proxy", false], ["enable_socks5", false]]),
    );
    const made = policy();
    const off = profile({ policy: { ...made, sandbox: { ...made.sandbox!, allowedHosts: [] } } }).text;
    expect(table(off, `permissions.${NAME}.network`)).toEqual(new Map([["enabled", false]]));
    expect(readToml(off).has(`permissions.${NAME}.network.domains`)).toBe(false);
    expect(off).not.toContain("network_proxy");
  });

  it("reads back to exactly its entries from a home folder with TOML's own characters", () => {
    const home = '/home/o"w=n#er';
    const state = `${home}/state`;
    const clone = `${state}/repos/octo/app`;
    const made: SecurityPolicy = {
      ...policy(),
      rules: [{ kind: "read", path: "~/.ssh" }, { kind: "edit", path: "~/.npmrc" }],
      sandbox: { writable: ["~/.npm"], allowedHosts: ["example.com"], outsideCommands: [], failIfUnavailable: true },
    };
    const place = { home, stateDir: state, realStateDir: state, worktree: `${state}/worktrees/octo/app/12`, clone, gitDir: `${clone}/.git/worktrees/12` };
    const { text } = profile({ policy: made, place, options: { realpath: (path) => path } });
    expect(filesOf(text)).toEqual(new Map([
      [`${home}/.npm`, "write"],
      [`${home}/.npmrc`, "read"],
      [`${home}/.ssh`, "deny"],
      [`${clone}/.git`, "write"],
      [`${clone}/.git/worktrees`, "read"],
      [`${clone}/.git/worktrees/12`, "write"],
    ]));
    expect([...readToml(text).keys()]).toEqual(["", "features", `permissions.${NAME}`, `permissions.${NAME}.filesystem`, `permissions.${NAME}.network`, `permissions.${NAME}.network.domains`]);
  });

  it("comes from a module that exports only it and the check doctor makes", () => {
    expect(Object.keys(profileModule)).toEqual(["closedFolders", "sessionProfile"]);
  });

  it("reads a real disk when no test gives one", async () => {
    const root = await realpath(await tempDir());
    const [home, state, clone] = [join(root, "home"), join(root, "state"), join(root, "state/repos/octo/app")];
    const place = { home, stateDir: state, realStateDir: state, worktree: join(state, "worktrees/octo/app/12"), clone, gitDir: join(clone, ".git/worktrees/12") };
    for (const folder of [home, place.worktree, place.gitDir, join(root, "keys")]) await mkdir(folder, { recursive: true });
    await symlink(join(root, "keys"), join(home, ".ssh"));
    const made = sessionProfile(renderCodexSessionSettings(policy({ stateDir: state, configDir: join(home, ".config/klyro"), realPaths: {} })), place);
    const files = filesOf(made.text, made.name);
    expect(files.get(join(home, ".ssh"))).toBe("deny");
    expect(files.get(join(root, "keys"))).toBe("deny");
    expect(files.get(join(home, ".npm"))).toBe("write");
  });
});

describe("the rules", () => {
  it("are each held by the entry that decides, Klyro's clones included", () => {
    const files = filesOf(profile().text);
    const clones = [`${GIVEN_STATE}/repos/*/*/.git/`, `${STATE}/repos/*/*/.git/`];
    const seen = new Set<string>();
    for (const rule of policy().rules ?? []) {
      if (rule.kind === "command" || rule.kind === "reach") continue;
      const start = clones.find((c) => rule.path.startsWith(c));
      if (start !== undefined) seen.add(rule.path.slice(start.length));
      const path = (start === undefined ? rule.path : `${CLONE}/.git/${rule.path.slice(start.length).replace("worktrees/*/", "worktrees/12/")}`)
        .replace(/\/\*\*$/, "")
        .replace(/^~\//, `${HOME}/`);
      for (const at of [path, `${path}/below`]) {
        expect(rule.kind === "read" ? ["deny"] : ["deny", "read"], `${rule.kind} ${rule.path}`).toContain(decided(files, at));
      }
    }
    expect([...seen].sort()).toEqual([...CLONE_PROTECTED].sort());
  });

  it("deny a credential folder by its given and its real path, and open nothing inside a denied one", () => {
    const files = filesOf(profile().text);
    expect(files.get(`${HOME}/.ssh`)).toBe("deny");
    expect(files.get("/srv/dotfiles/ssh")).toBe("deny");
    for (const path of files.keys()) expect(path).toMatch(/^\//);
    const denied = [...files].filter(([, mode]) => mode === "deny").map(([path]) => path);
    for (const [path, mode] of files) {
      if (mode !== "deny") expect(denied.filter((folder) => path === folder || path.startsWith(`${folder}/`)), path).toEqual([]);
    }
  });

  it("leave out a read-only path in a denied folder, which would open it", () => {
    const { text } = profile(withRule({ kind: "edit", path: "~/.ssh/config" }));
    expect(entry(text, `${HOME}/.ssh/config`)).toBeUndefined();
    expect(entry(text, "/srv/dotfiles/ssh/config")).toBeUndefined();
  });

  it.each(["a$$b", "a$&b", "a$'b"])("close the worktree's own files under the id %s, letter by letter", (id) => {
    const gitDir = `${CLONE}/.git/worktrees/${id}`;
    const { text } = profile({ place: { gitDir } });
    expect(entry(text, gitDir)).toBe("write");
    for (const file of ["config.worktree", "gitdir", "commondir"]) expect(entry(text, `${gitDir}/${file}`), file).toBe("read");
  });

  it("give the same text in the opposite order", () => {
    const made = policy();
    expect(profile({ policy: { ...made, rules: [...(made.rules ?? [])].reverse() } }).text).toBe(profile().text);
  });

  it("open the shared git folder, but no other worktree's part of it", () => {
    const files = filesOf(profile().text);
    expect(files.get(`${CLONE}/.git`)).toBe("write");
    expect(files.get(`${CLONE}/.git/worktrees`)).toBe("read");
    expect(files.get(GIT_DIR)).toBe("write");
    expect(decided(files, `${CLONE}/.git/objects/ab/cd`)).toBe("write");
    expect(decided(files, `${CLONE}/.git/worktrees/13/index`)).toBe("read");
    expect(decided(files, `${GIT_DIR}/index`)).toBe("write");
    expect(decided(files, `${GIT_DIR}/commondir`)).toBe("read");
  });

  it.each([
    "relative/x", "/", "~", "~other/x", "/a/../b", "~/../x", "~//x", "/a//b", "/a/", "/a\nb", "/a/*/b", "~/x/*", "/a?", "/**", "~/**", "",
    `${STATE}/repos/*/*/.git/HEAD`, `${STATE}/repos/*/*/config`, `${STATE}/repos/octo/*/.git/config`, "/elsewhere/repos/*/*/.git/config",
  ])("throw for %j, which Codex has no entry for", (path) => {
    expect(() => profile(withRule({ kind: "edit", path }))).toThrow("Codex cannot hold the edit rule for");
  });

  it("throw for a read rule over the clones, and for one that leads to a path Codex reads as a pattern", () => {
    expect(() => profile(withRule({ kind: "read", path: `${STATE}/repos/*/*/.git/config` }))).toThrow("Codex cannot hold the read rule for");
    expect(() => profile({ ...withRule({ kind: "read", path: "~/keys" }), options: { realpath: disk({ [`${HOME}/keys`]: "/srv/k[1]" }) } })).toThrow("leads to /srv/k[1]");
  });
});

describe("the place", () => {
  const other = `${STATE}/repos/octo/other`;
  it.each<[string, Partial<SessionPlace>]>([
    ["a clone outside the clones", { clone: "/srv/app", gitDir: "/srv/app/.git/worktrees/12" }],
    ["a clone too deep", { clone: `${CLONE}/deeper`, gitDir: `${CLONE}/deeper/.git/worktrees/12` }],
    ["a git folder of another clone", { gitDir: `${other}/.git/worktrees/12` }],
    ["the clone's own git folder", { gitDir: `${CLONE}/.git` }],
    ["an id of ..", { gitDir: `${CLONE}/.git/worktrees/..` }],
    ["an id of two names", { gitDir: `${CLONE}/.git/worktrees/a/b` }],
    ["an id with a pattern character", { gitDir: `${CLONE}/.git/worktrees/*` }],
    ["a worktree outside the worktrees", { worktree: `${HOME}/app` }],
    ["the folder of all worktrees", { worktree: `${STATE}/worktrees` }],
    ["a relative home folder", { home: "home" }],
    ["a state folder that is another one", { stateDir: "/srv/other-state" }],
  ])("throws for %s", (_what, place) => {
    expect(() => profile({ place })).toThrow(/^No Codex profile: the (?:clone|git folder|worktree|home folder|state folder) /);
  });

  it.each(["home", "realStateDir", "worktree", "clone", "gitDir"] as const)("throws when %s is a link", (key) => {
    expect(() => profile({ options: { realpath: disk({ [PLACE[key]]: "/srv/linked" }) } })).toThrow("is not a real path");
  });

  it.each<[string, DenyRule]>([
    ["in a denied path", { kind: "read", path: `${STATE}/worktrees/octo/**` }],
    ["that is a denied path", { kind: "read", path: PLACE.worktree }],
    ["that holds a denied path", { kind: "read", path: `${PLACE.worktree}/secret` }],
    ["in a read-only path, whose rule it would undo", { kind: "edit", path: `${STATE}/worktrees` }],
  ])("throws for a worktree %s", (_what, rule) => {
    expect(() => profile(withRule(rule))).toThrow("which Klyro keeps closed to a session");
  });

  it("throws for a clone and a git folder that hold a denied path", () => {
    for (const path of [`${CLONE}/x`, `${GIT_DIR}/x`]) expect(() => profile(withRule({ kind: "read", path })), path).toThrow("which Klyro keeps closed to a session");
  });
});

describe("the writable folders", () => {
  const writable = (folder: string, options: SessionProfileOptions = {}) => profile({ policy: policy({ writable: [folder] }), options });

  it.each([STATE, GIVEN_STATE, `${STATE}/repos`, `${STATE}/repos/o/other`, `${STATE}/worktrees`, `${STATE}/cache`, "~/.ssh", "~/.ssh/keys", "/srv/dotfiles/ssh", "/srv/dotfiles", HOME, "/home", `${CONFIG}/x`, "~/.npmrc"])(
    "throw for %s, which would open what Klyro keeps closed",
    (folder) => {
      expect(() => writable(folder)).toThrow(`sessions.sandbox.writable: ${folder} is, holds or lies in`);
    },
  );

  it.each(["cache", "~", "/", "~other/x", "/a/../b", "/a/*", "/a\nb"])("throw for %j, which is no plain path", (folder) => {
    expect(() => writable(folder)).toThrow("sessions.sandbox.writable: ");
  });

  it("escape the folder in the error", () => {
    expect(() => writable("/a\nb")).toThrow("/a\\u000ab");
  });

  it("are compared without letter case on macOS only", () => {
    expect(() => writable("~/.SSH", { platform: "darwin" })).toThrow("sessions.sandbox.writable: ~/.SSH");
    expect(entry(writable("~/.SSH").text, `${HOME}/.SSH`)).toBe("write");
  });

  it("are opened when nothing speaks against them, also one that is not there yet", () => {
    const { text, leftOut } = writable("/srv/cache", { realpath: disk({}, [`${HOME}/.npm`]) });
    for (const folder of [...DEFAULT_WRITABLE.map((path) => path.replace("~", HOME)), "/srv/cache"]) expect(entry(text, folder), folder).toBe("write");
    expect(leftOut).toEqual([]);
  });

  it.each(["/srv/npm", `${HOME}/.aws`])("are left out when a link to %s is in their place", (target) => {
    const { text, leftOut } = profile({ options: { realpath: disk({ [`${HOME}/.npm`]: target }) } });
    expect(leftOut).toEqual(["~/.npm"]);
    expect(entry(text, `${HOME}/.npm`)).toBeUndefined();
    expect(entry(text, target)).not.toBe("write");
  });

  it("are left out when not there, below a folder that is a link", () => {
    const { text, leftOut } = profile({ options: { realpath: disk({ [`${HOME}/.cache`]: "/srv/cache" }, ["/srv/cache/pip"]) } });
    expect(leftOut).toEqual(DEFAULT_WRITABLE.filter((folder) => folder.startsWith("~/.cache/")));
    expect(leftOut).toContain("~/.cache/pip");
    for (const path of [`${HOME}/.cache/pip`, "/srv/cache/pip"]) expect(entry(text, path), path).toBeUndefined();
  });

  it("are left out when a link leads to itself", () => {
    const plain = disk();
    const looped = (path: string) => {
      if (path === `${HOME}/.npm`) throw Object.assign(new Error("ELOOP"), { code: "ELOOP" });
      return plain(path);
    };
    expect(profile({ options: { realpath: looped } }).leftOut).toEqual(["~/.npm"]);
  });
});

describe("closedFolders", () => {
  it("names the folders with a link on the way, and no other", () => {
    const realpath = disk({ [`${HOME}/linked`]: "/srv/linked" });
    expect(profileModule.closedFolders(["~/plain", "~/linked", "~/linked/below", "~/missing"], HOME, realpath)).toEqual(["~/linked", "~/linked/below"]);
  });
});

describe("the macOS Keychain's folder", () => {
  const KEYCHAINS = `${HOME}/Library/Keychains`;
  /** Klyro's policy without its own rule for the folder, so that only the profile can close it. */
  const unnamed = (over: Partial<SessionSettingsInput> = {}): SecurityPolicy => {
    const whole = policy(over);
    return { ...whole, rules: (whole.rules ?? expect.fail("no rules")).filter((rule) => !("path" in rule && rule.path.includes("Keychains"))) };
  };
  const on = (platform: NodeJS.Platform, options: SessionProfileOptions = {}, over: Partial<SessionSettingsInput> = {}) => profile({ policy: unnamed(over), options: { platform, ...options } });

  it("is denied on macOS, though the policy does not name it, also when it is not there", () => {
    expect(JSON.stringify(unnamed())).not.toContain("Keychains");
    for (const missing of [[], [KEYCHAINS], [`${HOME}/Library`]]) expect(entry(on("darwin", { realpath: disk({}, missing) }).text, KEYCHAINS)).toBe("deny");
  });

  it("is denied by its real name too when it is a link", () => {
    const { text } = on("darwin", { realpath: disk({ [KEYCHAINS]: "/srv/keychains" }) });
    for (const path of [KEYCHAINS, "/srv/keychains"]) expect(entry(text, path), path).toBe("deny");
    expect(() => on("darwin", { realpath: disk({ [KEYCHAINS]: "/srv/key*" }) })).toThrow("~/Library/Keychains leads to /srv/key*, which Codex cannot hold");
  });

  it.each(["~/Library/Keychains", "~/Library/Keychains/x", "~/Library", "~/library/keychains"])("stops the start on macOS for the writable folder %s", (folder) => {
    expect(() => on("darwin", {}, { writable: [folder] })).toThrow(`sessions.sandbox.writable: ${folder} is, holds or lies in`);
    expect(entry(on("linux", {}, { writable: [folder] }).text, folder.replace("~", HOME))).toBe("write");
  });

  it("does not stand in for a denied path of the policy", () => {
    expect(() => profile({ policy: { ...policy(), rules: [{ kind: "edit", path: "~/.npmrc" }] }, options: { platform: "darwin" } })).toThrow("the policy denies no path");
  });

  it("gets no entry on Linux but the one of a policy that names it", () => {
    expect(on("linux").text).not.toContain("Keychains");
    expect(entry(profile().text, KEYCHAINS)).toBe("deny");
  });
});

describe("the hosts", () => {
  const hosts = (host: string) => profile({ policy: policy({ allowDomains: [host] }) }).text;

  it.each([
    "*", "localhost", "printer.local", "127.0.0.1", "[::1]", "example", "example.com:8443", "a b.example", ".example.com", "",
    "*.localhost", "app.localhost", "PRINTER.LOCAL", "*.printer.local", "*.com", "*.*.example.com", "a.*.example.com", "example.com.", "0x7f.0x1", "1.2.3.0x4", "-a.example",
  ])("throw for %j, with the setting's name", (host) => {
    expect(() => hosts(host)).toThrow("sessions.network.allow: ");
    if (host !== "") expect(() => hosts(host)).toThrow(host);
  });

  it("escape the host in the error", () => {
    expect(() => hosts("a\u202e.example")).toThrow("a\\u202e.example");
  });

  it("are each allowed by name, the defaults and a wildcard included", () => {
    expect(table(hosts("*.example.com"), `permissions.${NAME}.network.domains`)).toEqual(new Map([...DEFAULT_ALLOWED_DOMAINS, "*.example.com"].map((host) => [host, "allow"])));
  });

  it("are written once and in lower case", () => {
    expect([...table(hosts("GitHub.com"), `permissions.${NAME}.network.domains`).keys()]).toEqual([...DEFAULT_ALLOWED_DOMAINS]);
  });
});

describe("a policy a session on Codex cannot have", () => {
  const needs = "needs `sessions.sandbox.enabled` and a worker's sandbox, so no manager or triage can run there";
  it.each<[string, SecurityPolicy]>([
    ["without rules", { ...policy(), rules: null, sandbox: null }],
    ["without a sandbox", policy({ sandbox: false })],
    ["of a manager", policy({ role: "manager", sandbox: false })],
    ["of the triage", policy({ role: "triage", sandbox: false })],
    ["of a manager with a sandbox", policy({ role: "manager" })],
  ])("throws %s", (_what, made) => {
    expect(() => profile({ policy: made })).toThrow(needs);
  });

  it("throws without a denied path", () => {
    expect(() => profile({ policy: { ...policy(), rules: [{ kind: "edit", path: "~/.npmrc" }] } })).toThrow("the policy denies no path");
  });

  it("throws for a part it does not know, so none is passed over", () => {
    expect(() => sessionProfile({ ...renderCodexSessionSettings(policy()), more: true }, PLACE, OPTIONS)).toThrow("more");
  });
});
