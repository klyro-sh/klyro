import { readdir, readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { missingCapabilities, roleRefusal } from "../src/runtimes/capabilities.js";
import { renderClaudeSettings } from "../src/runtimes/claude-code/settings.js";
import { renderCodexSessionSettings } from "../src/runtimes/codex/session-settings.js";
import type { SessionRole } from "../src/runtimes/choices.js";
import { type KnownRuntime, resolveRuntime, RUNTIME_CAPABILITIES, type RuntimeCapability } from "../src/runtimes/index.js";
import type { SecurityPolicy } from "../src/runtimes/types.js";
import { AUTHOR_COMMANDS, AUTHOR_REFUSED } from "../src/sessions/author-commands.js";
import { CREDENTIAL_PATHS, klyroSecretPaths } from "../src/sessions/protected-paths.js";
import { AUTHOR_CLOSED_HOME, AUTHOR_CLOSED_STATE, AUTHOR_DENY, AUTHOR_OPEN_STATE, buildSecurityPolicy, ownMcpAddresses, type SessionSettingsInput } from "../src/sessions/sandbox.js";
import { sessionSecurityPolicy, type SessionServiceDeps, sessionSettingsJson, settingsBytes } from "../src/sessions/service.js";
import { fakeRunner, tempPaths } from "./helpers.js";

/** What a `track-author` session may reach (SPEC.md "The author role"). Nothing starts one yet. */

const stateDir = "/klyro-test/state";
const configDir = "/klyro-test/config";
const NO_SANDBOX = "bubblewrap missing; install it";
const host = (ok = true) => ({ configDir, support: async () => ({ ok, detail: ok ? "ok" : NO_SANDBOX }) });
type Host = ReturnType<typeof host>;
type Raw = { sessions?: Record<string, unknown>; runtimes?: Record<string, unknown> };

const deps = (raw: Raw = {}, sandbox: Host | undefined = host()) =>
  ({ config: parseConfig(raw), stateDir, home: "/klyro-test/home", ...(sandbox !== undefined ? { sandbox } : {}) }) as unknown as SessionServiceDeps;
const withoutHost = (): SessionServiceDeps => {
  const { sandbox: _sandbox, ...rest } = deps();
  return rest;
};

const claude = resolveRuntime(parseConfig({}), "claude-code");
const OFF: Raw = { sessions: { sandbox: { enabled: false } } };
const GUARD_ONLY: Raw = { sessions: { sandbox: { whenUnavailable: "guard-only" } } };

const INPUT: SessionSettingsInput = {
  role: "track-author",
  stateDir,
  configDir,
  sandbox: true,
  failIfUnavailable: true,
  allowDomains: ["example.com"],
  writable: ["/opt/extra"],
  autoCompactPercent: null,
  remoteControl: "off",
  ownMcpAddresses: ownMcpAddresses(6767),
};

interface Rendered {
  readonly env: Readonly<Record<string, string>>;
  readonly permissions: { readonly deny: readonly string[]; readonly blockWritesOutsideWorkingDirectories: boolean };
  readonly sandbox: { readonly network: Record<string, unknown> };
}
const rendered = async (raw: Raw = {}) => (await sessionSettingsJson(deps(raw), "a", "track-author")) as unknown as Rendered;

/**
 * Whether a deny pattern matches a command, as Claude Code's documentation has
 * it: `*` is any text, spaces included, and ` *` at the end matches the bare
 * command too when it is the pattern's only wildcard.
 *   https://code.claude.com/docs/en/permissions#wildcard-patterns
 * It is this file's own reading: no real Claude Code matched these patterns.
 */
function matches(pattern: string, command: string): boolean {
  const bare = pattern.endsWith(" *") && pattern.indexOf("*") === pattern.length - 1 ? pattern.slice(0, -2) : pattern;
  const text = bare.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${text}${bare === pattern ? "" : "(?: .*)?"}$`).test(command);
}
const denied = (command: string) => AUTHOR_DENY.some((pattern) => matches(pattern, command));

describe("a track author without a sandbox", () => {
  const CASES: readonly (readonly [string, () => SessionServiceDeps, string])[] = [
    ["with sessions.sandbox.enabled off", () => deps(OFF), "sessions.sandbox.enabled is off"],
    ["with no sandbox host", withoutHost, "without a sandbox host"],
    ["on a machine that has none", () => deps({}, host(false)), NO_SANDBOX],
    ["on a machine that has none, with whenUnavailable at guard-only", () => deps(GUARD_ONLY, host(false)), NO_SANDBOX],
  ];

  it.each(CASES)("is refused %s", async (_where, made, cause) => {
    await expect(sessionSecurityPolicy(made(), "track-author", claude)).rejects.toThrow(cause);
  });

  it("leaves a manager's and a worker's answers in the same four places as they were", async () => {
    const answers = async (role: SessionRole) =>
      Promise.all(
        CASES.map(([, made]) =>
          sessionSecurityPolicy(made(), role, claude).then(
            ({ rules, sandbox }) => [rules === null ? "no rules" : "rules", sandbox === null ? "no sandbox" : "sandbox"].join(", "),
            (error: Error) => error.message,
          ),
        ),
      );
    expect(await answers("manager")).toEqual(["no rules, no sandbox", "no rules, no sandbox", "rules, no sandbox", "rules, no sandbox"]);
    expect(await answers("worker")).toEqual([
      "no rules, no sandbox",
      "no rules, no sandbox",
      `no worker starts without the Bash sandbox: ${NO_SANDBOX}; or set sessions.sandbox.whenUnavailable to "guard-only" to run workers with the guard alone`,
      "rules, no sandbox",
    ]);
  });

  it("gets no policy from the builder, and no settings from Claude Code's renderer", () => {
    expect(() => buildSecurityPolicy({ ...INPUT, sandbox: false })).toThrow("track-author");
    expect(() => buildSecurityPolicy({ ...INPUT, failIfUnavailable: false })).toThrow("track-author");
    const policy = buildSecurityPolicy(INPUT);
    for (const lost of [{ sandbox: null }, { rules: null }, { rules: null, sandbox: null }]) expect(() => renderClaudeSettings({ ...policy, ...lost })).toThrow("track-author");
    expect(() => renderClaudeSettings(policy)).not.toThrow();
  });
});

describe("the runtimes a track author may run on", () => {
  const lacking = (...lacks: RuntimeCapability[]): KnownRuntime => ({ ...claude, capabilities: new Set(RUNTIME_CAPABILITIES.filter((c) => !lacks.includes(c))) });

  it("are Claude Code, and no codex or local-pi one", () => {
    const config = parseConfig({ runtimes: { cx: { kind: "codex" }, desk: { kind: "local-pi", local: { server: "rec", model: "flint" } } } });
    expect(roleRefusal("track-author", claude, config)).toBeUndefined();
    expect(roleRefusal("track-author", resolveRuntime(config, "cx"), config)).toContain("track-author cannot run on runtime cx");
    expect(roleRefusal("track-author", resolveRuntime(config, "desk"), config)).toContain("track-author cannot run on runtime desk: it lacks");
  });

  it("have the guard, the deny rules and the sandbox, whatever the settings say", () => {
    for (const raw of [{}, OFF, GUARD_ONLY]) {
      for (const capability of ["file-deny-rules", "pre-tool-hook", "os-sandbox"] as const) {
        expect(missingCapabilities("track-author", lacking(capability), parseConfig(raw)), capability).toEqual([capability]);
      }
    }
  });

  it("are refused in order: a missing capability, a role they do not run, then the sandbox setting", () => {
    const config = parseConfig(OFF);
    const workers = { sessionRoles: ["worker"] } as const;
    expect(roleRefusal("track-author", { ...lacking("os-sandbox"), ...workers }, config)).toContain("it lacks os-sandbox");
    expect(roleRefusal("track-author", { ...claude, ...workers }, config)).toContain("runs only worker sessions");
    expect(roleRefusal("track-author", claude, config)).toBe("track-author cannot run on runtime claude-code: it runs only in the sandbox, and sessions.sandbox.enabled is off");
  });

  it("leave out Codex, whose renderer refuses the role and a reach rule", () => {
    expect(() => renderCodexSessionSettings(buildSecurityPolicy(INPUT))).toThrow("track-author");
    const worker = buildSecurityPolicy({ ...INPUT, role: "worker" });
    expect(() => renderCodexSessionSettings(worker)).not.toThrow();
    for (const what of ["web", "connectors"] as const) {
      const policy: SecurityPolicy = { ...worker, rules: [...(worker.rules ?? []), { kind: "reach", what }] };
      expect(() => renderCodexSessionSettings(policy), what).toThrow(/reach.*Codex|Codex.*reach/);
    }
  });
});

describe("a track author's Claude Code settings", () => {
  const OWNER: Raw = { sessions: { network: { allow: ["example.com"] }, sandbox: { writable: ["~/.cache/extra", "/opt/extra"] } } };

  it("are the whole file in the fixture, also with folders and hosts the owner added", async () => {
    const file = join(import.meta.dirname, "fixtures", "claude-settings", "track-author.json");
    await expect(settingsBytes({ ...(await rendered()) })).toMatchFileSnapshot(file);
    await expect(settingsBytes({ ...(await rendered(OWNER)) })).toMatchFileSnapshot(file);
  });

  it("open no folder, no host and no command outside the sandbox", async () => {
    for (const raw of [{}, OWNER]) {
      const settings = await rendered(raw);
      expect(settings.sandbox).toEqual({
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        excludedCommands: [],
        filesystem: { allowWrite: [] },
        network: { allowedDomains: [], strictAllowlist: true },
      });
      expect(settings.permissions.blockWritesOutsideWorkingDirectories).toBe(true);
      expect(settings.permissions.deny).toEqual(
        expect.arrayContaining(["WebFetch", "WebSearch", "Monitor", "mcp__*", "ListMcpResourcesTool", "ReadMcpResourceTool", "McpEvents", "ReadMcpResourceDirTool"]),
      );
    }
  });

  it("keep other sessions' environment files unread, once, and never name the egress proxy", async () => {
    const raw: Raw = { sessions: { network: { egressProxy: true } } };
    expect((await sessionSecurityPolicy(deps(raw), "track-author", claude)).sandbox).not.toHaveProperty("egressPort");
    for (const settings of [await rendered(), await rendered(raw)]) {
      expect(settings.permissions.deny.filter((rule) => rule === "Read(~/.claude/session-env/**)")).toHaveLength(1);
      expect(settings.sandbox.network).not.toHaveProperty("httpProxyPort");
      expect(settings.sandbox.network).not.toHaveProperty("socksProxyPort");
    }
  });

  it("deny every credential path and every secret of Klyro's, read and edited", async () => {
    const { deny } = (await rendered()).permissions;
    const paths = [
      ...CREDENTIAL_PATHS.flatMap((path) => [path, `${path}/**`]),
      ...klyroSecretPaths(stateDir, configDir).map(({ path, folder }) => `/${path}${folder ? "/**" : ""}`),
    ];
    expect(paths.length).toBeGreaterThan(CREDENTIAL_PATHS.length * 2);
    expect(paths.flatMap((path) => [`Read(${path})`, `Edit(${path})`]).filter((rule) => !deny.includes(rule))).toEqual([]);
  });

  it("are the only ones with a reach rule", () => {
    const reach = (role: SessionRole) => (buildSecurityPolicy({ ...INPUT, role }).rules ?? []).filter((rule) => rule.kind === "reach");
    expect(reach("track-author")).toHaveLength(2);
    for (const role of ["manager", "worker", "triage"] as const) expect(reach(role), role).toEqual([]);
  });
});

describe("what a track author's Claude Code loads", () => {
  it("is no connector, no bundled skill and no CLAUDE.md, and its commands get no credential", async () => {
    const LOADS = { disableClaudeAiConnectors: true, disableBundledSkills: true, claudeMdExcludes: ["**"] };
    const env = { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false", CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" };
    expect(await rendered()).toMatchObject(LOADS);
    expect((await rendered()).env).toEqual(env);
    expect((await rendered({ sessions: { "track-author": { autoCompactPercent: 40 } } })).env).toEqual({ ...env, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "40" });
    for (const role of ["manager", "worker", "triage"] as const) {
      const other = await sessionSettingsJson(deps(), "a", role);
      for (const key of Object.keys(LOADS)) expect(other, role).not.toHaveProperty(key);
      expect(other.env, role).not.toHaveProperty("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB");
    }
  });
});

describe("what a track author may read", () => {
  const REAL = "/real/state";
  const HOME = "/klyro-test/home";
  const rules = (role: SessionRole = "track-author") => buildSecurityPolicy({ ...INPUT, role, realPaths: { [stateDir]: REAL } }).rules ?? [];
  const reads = rules().flatMap((rule) => (rule.kind === "read" ? [rule.path] : []));
  /** The first path segment of an entry of the lists: a file's or a folder's name below the state folder. */
  const nameOf = (path: string) => path.split("/")[0] ?? "";
  const decided = new Set([
    ...AUTHOR_CLOSED_STATE.map(nameOf),
    ...AUTHOR_OPEN_STATE,
    ...klyroSecretPaths("/s", "/c").flatMap(({ path }) => (path.startsWith("/s/") ? [nameOf(path.slice(3))] : [])),
  ]);
  const undecided = (names: readonly string[]) => [...new Set(names)].filter((name) => !decided.has(name) && !name.endsWith(".lock"));
  /** Every source of src/ by its path there. */
  const sourcesOf = async () => {
    const root = join(import.meta.dirname, "..", "src");
    const files = (await readdir(root, { recursive: true })).filter((file) => /\.tsx?$/.test(file)).sort();
    return new Map(await Promise.all(files.map(async (file) => [file, await readFile(join(root, file), "utf8")] as const)));
  };
  /** The names a source puts below the state folder as a text, with a path function or in a template. */
  const joined = (source: string) =>
    [...source.matchAll(/\b(?:join|resolve)\(\s*(?:[\w.]+\.)?(?:s|realS)tateDir,\s*"([^"]+)"|\$\{(?:[\w.]+\.)?(?:s|realS)tateDir\}\/([\w.-]+)/g)].map((match) => nameOf(match[1] ?? match[2] ?? ""));

  /** What a source joins directly to the state folder that is no text in quotes: a constant, a template or a spread. */
  const built = (source: string) => [...source.matchAll(/\bjoin\(\s*(?:[\w.]+\.)?(?:s|realS)tateDir,(?!\s*")\s*(`[^`]*`|[^,()]+)/g)].map((match) => (match[1] ?? "").trim());
  /** Each of those in src/, with the names it stands for; a lock file, a probe that is removed at once and a path below a name that is decided have none. */
  const BUILT: Readonly<Record<string, readonly string[]>> = {
    BUDGET_DIR: ["github-budget"],
    JOBS_DIR: ["admin"],
    REMOTE_KEYS_NAME: ["remote-keys.json"],
    REMOTE_OWNER_KEYS_NAME: ["memory"],
    "`findings-promote-${id}.lock`": [],
    "`trust-${name}.lock`": [],
    "`.doctor-${randomBytes(4).toString(\"hex\")}`": [],
    // src/pipeline/trust.ts: `repos/<owner>/<repo>`; src/snapshot.ts: what is in `managers/`.
    "...below": ["repos"],
    folder: ["managers"],
    path: ["managers"],
  };

  /** The kinds of use of the state folder that could lead to a name in it past `join`: a path function, a template, a sum, another name for the folder, or a field with one. */
  const kindsOf = (source: string) => {
    const folder = String.raw`(?:[\w.]+\.)?(?:s|realS)tateDir\b`;
    const forms = {
      function: String.raw`\b(?:resolve|relative|normalize|realpath)\(\s*${folder}`,
      template: String.raw`\$\{${folder}\}/`,
      sum: String.raw`\b${folder}\s*\+(?!\+)`,
      alias: String.raw`\b\w+\s*=\s*(?:await\s+)?${folder}(?=\s*[;,)\n]|\s*\?\?)`,
      field: String.raw`\b(?!(?:s|realS)tateDir\b)\w+:\s*${folder}(?=\s*[,})\n])|\b(?:s|realS)tateDir:\s*(?!(?:string|stateDir|realStateDir)\b)\w+(?=\s*[,}])`,
    };
    return Object.entries(forms).flatMap(([kind, form]) => (new RegExp(form).test(source) ? [kind] : []));
  };
  /** The files of src/ with such a use, and its kinds. All lead to the folder itself or to a name that is decided. */
  const ELSEWHERE: Readonly<Record<string, readonly string[]>> = {
    "commands/decisions.ts": ["field"],
    "helper.ts": ["function", "field"],
    "janitor/janitor.ts": ["field"],
    "pipeline/trust.ts": ["function"],
    "plugin/hooks.ts": ["function"],
    "runtimes/codex/session-file.ts": ["function"],
    "runtimes/codex/session-profile.ts": ["function", "template"],
    "runtimes/codex/session-readiness.ts": ["template", "field"],
    "runtimes/opencode/index.ts": ["field"],
    "secret-store/sops-age.ts": ["field"],
    "sessions/launch-record.ts": ["field"],
    "sessions/launched-with.ts": ["function"],
    "sessions/restore.ts": ["alias"],
    "sessions/service.ts": ["field"],
    "token-cost.ts": ["function"],
  };

  /** The items of an argument or parameter list that starts at `start`. */
  const items = (text: string, start: number): string[] => {
    const found: string[] = [];
    let depth = 0;
    let from = start;
    for (let at = start; at < text.length; at++) {
      const char = text[at] ?? "";
      if ("([{".includes(char)) depth++;
      else if (")]}".includes(char) && depth-- === 0) return [...found, text.slice(from, at).trim()];
      else if (char === "," && depth === 0) {
        found.push(text.slice(from, at).trim());
        from = at + 1;
      }
    }
    return found;
  };
  /** The functions and classes of `sources` that get the state folder as an argument and call it something else, as `file: name`. One that no source declares counts as the caller's. */
  const renamed = (sources: ReadonlyMap<string, string>): string[] => {
    const parameters = (file: string, name: string) => {
      const text = sources.get(file) ?? "";
      const starts = [String.raw`\bfunction\s+${name}(?:<[^(]*>)?\(`, String.raw`\bconst\s+${name}\s*=\s*(?:async\s*)?\(`, String.raw`\bclass\s+${name}\b[^]*?\bconstructor\(`];
      const match = starts.map((start) => new RegExp(start).exec(text)).find((found) => found !== null);
      return match ? items(text, match.index + match[0].length) : undefined;
    };
    const found = new Set<string>();
    for (const [file, text] of sources) {
      const imports = new Map<string, { from: string; name: string }>();
      for (const [, names = "", from = ""] of text.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g)) {
        for (const entry of names.split(",")) {
          const [name = "", as = name] = entry.trim().replace(/^type /, "").split(/\s+as\s+/);
          if (name !== "") imports.set(as, { from, name });
        }
      }
      for (const call of text.matchAll(/(?<![.\w])(\w+)\(/g)) {
        const at = items(text, call.index + call[0].length).findIndex((item) => /^(?:[\w.]+\.)?(?:s|realS)tateDir$/.test(item));
        const local = call[1] ?? "";
        const imported = imports.get(local);
        // Node's own functions are the scans' above.
        if (at < 0 || (imported && !imported.from.startsWith("."))) continue;
        const name = imported?.name ?? local;
        const home = imported ? posix.join(posix.dirname(file), imported.from).replace(/\.js$/, ".ts") : file;
        // One that is passed on by another file, or loaded late, is looked for by its name.
        const declared = [home, ...sources.keys()].find((other) => parameters(other, name) !== undefined);
        const parameter = declared === undefined ? undefined : parameters(declared, name)?.[at];
        if (parameter === undefined || !/\b(?:s|realS)tateDir\b/.test(parameter)) found.add(`${declared ?? file}: ${name}`);
      }
    }
    return [...found].sort();
  };
  /**
   * Those of src/. Each makes, resolves, compares or prints the folder it gets, but for these: `both` gives it to the
   * lists of this policy, `runFolder` stands for `withRunFolder`, whose parameter is called stateDir, and so is
   * `autoUpdateView`'s, which the comma in the type before it hides.
   */
  const RENAMED: readonly string[] = [
    "autoupdate.ts: autoUpdateView",
    "fsutil.ts: ensurePrivateDir",
    "helper.ts: refuse",
    "runtimes/codex/local-model.ts: runFolder",
    "runtimes/codex/session-profile.ts: isPlain",
    "runtimes/codex/session-profile.ts: realpath",
    "runtimes/codex/session-profile.ts: refuse",
    "runtimes/codex/session-readiness.ts: realName",
    "sessions/credential-files.ts: realName",
    "sessions/protected-paths.ts: both",
    "sessions/protected-paths.ts: realOf",
    "sessions/sandbox.ts: absolute",
    "sessions/sandbox.ts: both",
    "sessions/service.ts: real",
    "text.ts: safeText",
  ];

  /**
   * Whether a read rule covers a path. This file's own matcher, not Claude
   * Code's: `**` is any text, `*` any text without a slash, `~` the home
   * folder, and a rule on a folder also covers what is in it.
   */
  const covers = (rule: string, path: string) => {
    const text = rule.replace(/^~/, HOME).split("**").map((part) => part.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*");
    return new RegExp(`^${text}(?:/.*)?$`).test(path);
  };
  const closed = (path: string) => reads.some((rule) => covers(rule, path));

  it("has a read rule for every path of both lists, by both names of the state folder, which no other role gets", () => {
    const wanted = [...[stateDir, REAL].flatMap((dir) => AUTHOR_CLOSED_STATE.map((name) => `${dir}/${name}`)), ...AUTHOR_CLOSED_HOME];
    expect(wanted.filter((path) => !reads.includes(path))).toEqual([]);
    for (const role of ["manager", "worker", "triage"] as const) {
      expect(rules(role).filter((rule) => rule.kind === "read" && wanted.includes(rule.path)), role).toEqual([]);
    }
  });

  it("is rendered as a Read rule for each", async () => {
    const { deny } = (await rendered()).permissions;
    const wanted = [...AUTHOR_CLOSED_STATE.map((name) => `Read(/${stateDir}/${name})`), ...AUTHOR_CLOSED_HOME.map((path) => `Read(${path})`)];
    expect(wanted.filter((rule) => !deny.includes(rule))).toEqual([]);
  });

  it("leaves out other sessions' files, and keeps its own folder, the repo memory and its skills", () => {
    for (const dir of [stateDir, REAL]) {
      for (const path of ["repos/o/r/src/a.ts", "worktrees/o/r/1/a.ts", "events/o__r__1.jsonl", "managers/o/r/1/x", "friction.log", "sessions/a/launch.json", "codex-home/sessions/a"]) {
        expect(closed(`${dir}/${path}`), path).toBe(true);
      }
      for (const path of ["authors/x/notes.md", "authors/x/checkouts/o/r/src/a.ts", "memory/x.json", "role-plugin/x/skills/a/SKILL.md"]) {
        expect(reads.filter((rule) => covers(rule, `${dir}/${path}`)), path).toEqual([]);
      }
    }
    for (const path of ["projects/a/b.jsonl", "file-history/a/b", "history.jsonl"]) expect(closed(`${HOME}/.claude/${path}`), path).toBe(true);
  });

  it("is decided for every name src/ joins to the state folder", async () => {
    const names = [...(await sourcesOf()).values()].flatMap(joined);
    expect(names).toEqual(expect.arrayContaining(["repos", "events", "friction.log", "sessions", "role-plugin"]));
    // A name that is new here goes in AUTHOR_CLOSED_STATE or, with its reason, in AUTHOR_OPEN_STATE (src/sessions/sandbox.ts).
    expect(undecided(names)).toEqual([]);
    const sample = 'join(stateDir, "new-a"); join(this.stateDir, "new-b", x); join(deps.stateDir, "new-c"); join(this.deps.stateDir, "new-d.lock"); join(\n  deps.paths.stateDir,\n  "new-e",\n)';
    expect(undecided(joined(sample))).toEqual(["new-a", "new-b", "new-c", "new-e"]);
  });

  it("is decided for every name src/ builds from a constant or a template and joins to the state folder", async () => {
    const found = [...(await sourcesOf()).values()].flatMap(built);
    // One that is new here goes in BUILT with the names it stands for, and one that is gone leaves it.
    expect([...new Set(found)].sort()).toEqual(Object.keys(BUILT).sort());
    expect(undecided(Object.values(BUILT).flat())).toEqual([]);
    expect(built('join(stateDir, NEW_DIR, "x"); join(this.deps.stateDir, `new-${id}.json`); join(stateDir, "text")')).toEqual(["NEW_DIR", "`new-${id}.json`"]);
  });

  it("knows every file of src/ that uses the state folder another way", async () => {
    const found = [...(await sourcesOf())].map(([file, source]) => [file, kindsOf(source)] as const).filter(([, kinds]) => kinds.length > 0);
    // A new one goes in ELSEWHERE once the names it leads to are in one of the lists, and one that is gone leaves it.
    expect(Object.fromEntries(found)).toEqual(ELSEWHERE);
  });

  it.each([
    ["function", 'resolve(stateDir, "new")'],
    ["function", "const dir = await realpath(stateDir);"],
    ["template", "`${deps.paths.stateDir}/${name}`"],
    ["sum", 'paths.stateDir + "/new"'],
    ["alias", "const dir = paths.stateDir;"],
    ["field", "const { stateDir: dir } = paths;"],
    ["field", "write({ dir: deps.stateDir })"],
  ])("finds a %s in %s", (kind, source) => {
    expect(kindsOf(source)).toEqual([kind]);
  });

  it("knows every function of src/ that gets the state folder under another name", async () => {
    // A new one goes in RENAMED once it puts no name below the folder, or its parameter is called stateDir.
    expect(renamed(await sourcesOf())).toEqual([...RENAMED].sort());
  });

  it("finds a function that gets the state folder under another name", () => {
    const sources = new Map([
      ["a.ts", 'import { far as near, same } from "./b/c.js";\nnear(1, deps.stateDir); same(stateDir); own(paths.stateDir); new Store(stateDir); lost(stateDir);\nfunction own(dir: string) {}'],
      ["b/c.ts", "export function far(n: number, dir: string) {}\nexport const same = (stateDir: string) => 1;\nclass Store { constructor(private readonly folder: string) {} }"],
    ]);
    expect(renamed(sources)).toEqual(["a.ts: lost", "a.ts: own", "b/c.ts: Store", "b/c.ts: far"]);
  });

  it("is decided for the names that src/ builds another way or SPEC.md lists", () => {
    const folders = ["repos", "worktrees", "events", "managers", "triage", "checked", "checks", "handoff", "cache", "codex-home", "run", "sent", "logs", "reports", "admin", "egress-ca", "github-budget", "update"];
    const files = ["friction.log", "findings.json", "activity-log.jsonl", "chat-questions.jsonl", "helper-runs.jsonl", "session-runtimes.jsonl", "settings.log", "overlaps.json", "job-failures.json"];
    const triage = ["triage-changes.json", "triage-held.json", "triage-runs.jsonl", "triage-standing.json", "triage-trouble.json", "triage.last", "triage.resumed"];
    expect(AUTHOR_CLOSED_STATE).toEqual(expect.arrayContaining([...folders.map((name) => `${name}/**`), ...files, ...triage]));
    expect(undecided([...folders, ...files, ...triage, "memory", "role-plugin", "authors"])).toEqual([]);
    expect(AUTHOR_OPEN_STATE).toEqual(["memory", "role-plugin", "authors"]);
  });
});

describe("the commands a track author may run", () => {
  it("are decided for every top-level command of the CLI, the hidden ones too", async () => {
    const program = buildProgram({ env: {}, paths: await tempPaths(), run: fakeRunner(() => undefined).run, out: () => {}, fail: () => {}, interactive: async () => 0 });
    const names = program.commands.flatMap((command) => [command.name(), ...command.aliases()]);
    expect(names).toEqual(expect.arrayContaining(["doctor", "prove", "egress", "outside-commands", "recall"]));
    // A command that is new here goes in AUTHOR_COMMANDS or AUTHOR_REFUSED (src/sessions/author-commands.ts).
    expect([...AUTHOR_COMMANDS, ...AUTHOR_REFUSED].sort()).toEqual([...names].sort());
  });

  it("have a deny pattern in every form when they are not on the list, which matches bare and with arguments by the documented syntax", () => {
    for (const name of AUTHOR_REFUSED) {
      expect(AUTHOR_DENY, name).toEqual(expect.arrayContaining([`klyro ${name}*`, `*dist/bin.js ${name}*`, `env klyro ${name}*`, `env * klyro ${name}*`]));
      for (const call of [`klyro ${name}`, `klyro ${name} x --y`, `node /k/dist/bin.js ${name} x`, `env klyro ${name} x`, `env A=1 klyro ${name} x`]) expect(denied(call), call).toBe(true);
    }
  });

  it("are matched by no deny pattern in any form, so no refused name is the start of an allowed one", () => {
    for (const name of AUTHOR_COMMANDS) {
      for (const call of [`klyro ${name}`, `klyro ${name} x --y`, `node /k/dist/bin.js ${name} x`, `env klyro ${name} x`, `env A=1 klyro ${name} x`]) {
        expect(AUTHOR_DENY.filter((pattern) => matches(pattern, call)), call).toEqual([]);
      }
    }
  });

  it("have deny patterns that match gh and the programs that print a sign-in, and none that matches recall or git's reads, by the documented syntax", () => {
    for (const call of ["gh", "gh auth token", "git credential fill", "git credential-osxkeychain get", "git-credential-osxkeychain get", "security find-generic-password -w", "secret-tool lookup a b"]) {
      expect(denied(call), call).toBe(true);
    }
    for (const call of ["klyro recall o/r words", "git log", "git diff"]) expect(AUTHOR_DENY.filter((pattern) => matches(pattern, call)), call).toEqual([]);
  });
});
