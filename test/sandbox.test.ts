import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildBaseSettings,
  buildSessionSettings,
  DEFAULT_ALLOWED_DOMAINS,
  EXCLUDED_COMMANDS,
  parseClaudeVersion,
  sandboxReadiness,
  sandboxSupport,
  versionAtLeast,
  WORKER_DENY,
} from "../src/sessions/sandbox.js";
import { fakeRunner } from "./helpers.js";

const base = { stateDir: "/Users/me/.local/state/klyro", configDir: "/Users/me/.config/klyro", allowDomains: [], writable: [], autoCompactPercent: null, remoteControl: "owner" } as const;

describe("buildSessionSettings", () => {
  it("denies credentials and Klyro's secrets to the file tools, with absolute and home-relative patterns only", () => {
    const settings = buildSessionSettings({ ...base, role: "worker", sandbox: true, failIfUnavailable: true });
    const deny = (settings.permissions as { deny: string[] }).deny;
    for (const path of ["~/.ssh", "~/.aws", "~/.gnupg", "~/.config/gh", "~/.netrc", "~/.config/gcloud", "~/.azure", "~/.kube"]) {
      expect(deny).toContain(`Read(${path}/**)`);
      expect(deny).toContain(`Edit(${path}/**)`);
    }
    expect(deny).toContain("Read(//Users/me/.local/state/klyro/decisions/**)");
    expect(deny).toContain("Read(//Users/me/.local/state/klyro/passkey.json)");
    expect(deny).toContain("Edit(//Users/me/.config/klyro/**)");
    expect(deny).toContain("Edit(~/.npmrc)");
    // Accepted overlaps change only through `klyro overlaps accept`.
    expect(deny).toContain("Edit(//Users/me/.local/state/klyro/overlaps.json)");
    // A single leading slash would anchor at the settings file's folder.
    expect(deny.filter((rule) => !rule.startsWith("Bash(")).every((rule) => /^(?:Read|Edit)\((?:~\/|\/\/)/.test(rule))).toBe(true);
  });

  it("keeps every role's file tools out of launch records, the session registry and the restore list, by both names", () => {
    const state = base.stateDir.slice(1);
    for (const role of ["manager", "worker", "triage"] as const) {
      const deny = (buildSessionSettings({ ...base, role, sandbox: role === "worker", failIfUnavailable: role === "worker" }).permissions as { deny: string[] }).deny;
      for (const p of ["sessions/**", "sessions.json", "restore.json"]) {
        expect(deny).toContain(`Read(//${state}/${p})`);
        expect(deny).toContain(`Edit(//${state}/${p})`);
      }
      const linked = (
        buildSessionSettings({ ...base, role, sandbox: false, failIfUnavailable: false, realPaths: { [base.stateDir]: "/private/state" } }).permissions as { deny: string[] }
      ).deny;
      for (const dir of [state, "private/state"]) {
        for (const p of ["sessions/**", "sessions.json", "restore.json"]) {
          expect(linked).toContain(`Read(//${dir}/${p})`);
          expect(linked).toContain(`Edit(//${dir}/${p})`);
        }
      }
    }
  });

  it("keeps every role's file tools from editing the repo memory, by both names, and leaves it readable", () => {
    const state = base.stateDir.slice(1);
    for (const role of ["manager", "worker", "triage"] as const) {
      const deny = (buildSessionSettings({ ...base, role, sandbox: role === "worker", failIfUnavailable: role === "worker" }).permissions as { deny: string[] }).deny;
      expect(deny).toContain(`Edit(//${state}/memory/**)`);
      expect(deny.some((rule) => rule.startsWith("Read(") && rule.includes("/memory"))).toBe(false);
      const linked = (
        buildSessionSettings({ ...base, role, sandbox: false, failIfUnavailable: false, realPaths: { [base.stateDir]: "/private/state" } }).permissions as { deny: string[] }
      ).deny;
      for (const dir of [state, "private/state"]) expect(linked).toContain(`Edit(//${dir}/memory/**)`);
    }
  });

  it("runs klyro remember outside a worker's sandbox and keeps klyro recall inside it", () => {
    expect(EXCLUDED_COMMANDS).toContain("klyro remember *");
    expect(EXCLUDED_COMMANDS.some((c) => c.startsWith("klyro recall"))).toBe(false);
  });

  it("runs klyro forget outside a worker's sandbox, as it writes the repo memory", () => {
    expect(EXCLUDED_COMMANDS).toContain("klyro forget *");
  });

  it("refuses a Read and an Edit of a launch record, sessions.json and restore.json for every role", () => {
    // No matcher for Claude Code's Read/Edit rules exists here: each concrete path names the rule that covers it.
    // `sessions/**` is a gitignore pattern that matches every file under sessions/, launch.json included.
    const state = base.stateDir.slice(1);
    const covering: Array<[string, string]> = [
      [`${base.stateDir}/sessions/klyro-worker-o-r-1-abcdef/launch.json`, `//${state}/sessions/**`],
      [`${base.stateDir}/sessions.json`, `//${state}/sessions.json`],
      [`${base.stateDir}/restore.json`, `//${state}/restore.json`],
    ];
    for (const role of ["manager", "worker", "triage"] as const) {
      const deny = (buildSessionSettings({ ...base, role, sandbox: role === "worker", failIfUnavailable: role === "worker" }).permissions as { deny: string[] }).deny;
      for (const [path, rule] of covering) {
        const pattern = rule.slice(1);
        expect(pattern.endsWith("/**") ? path.startsWith(pattern.slice(0, -2)) : path === pattern).toBe(true);
        expect(deny).toContain(`Read(${rule})`);
        expect(deny).toContain(`Edit(${rule})`);
      }
    }
  });

  it("leaves local ports closed, since opening them would also let a worker reach Klyro's own page", () => {
    const settings = buildSessionSettings({ ...base, role: "worker", sandbox: true, failIfUnavailable: true });
    expect((settings.sandbox as { network: object }).network).not.toHaveProperty("allowLocalBinding");
  });

  it("keeps a worker from writing the config, attributes and hooks of Klyro's clones, but not their objects, refs or index", () => {
    const deny = (buildSessionSettings({ ...base, role: "worker", sandbox: true, failIfUnavailable: true }).permissions as { deny: string[] }).deny;
    const git = "//Users/me/.local/state/klyro/repos/*/*/.git";
    for (const p of ["config", "config.worktree", "info/**", "hooks/**", "worktrees/*/config.worktree", "worktrees/*/gitdir", "worktrees/*/commondir"]) {
      expect(deny).toContain(`Edit(${git}/${p})`);
    }
    const clone = deny.filter((rule) => rule.includes("/repos/"));
    for (const writable of ["objects", "objects/**", "refs", "refs/**", "logs/**", "index", "HEAD", "packed-refs"]) {
      expect(clone.some((rule) => rule.endsWith(`/.git/${writable})`) || rule.endsWith(`/worktrees/*/${writable})`))).toBe(false);
    }
    expect(deny).toContain(`Edit(${git}/objects/info/alternates)`);
    // The worker's playbook never asks for a repo config write.
    const skill = readFileSync(join(import.meta.dirname, "..", "plugin", "skills", "worker", "SKILL.md"), "utf8");
    expect(skill).toContain("read-only to you");
    expect(skill).not.toMatch(/`git config (?:--\S+ )*[\w.-]+ \S/);
    // Behind a symlink, every Klyro path is denied by its real name too.
    const linked = (
      buildSessionSettings({ ...base, role: "worker", sandbox: true, failIfUnavailable: true, realPaths: { [base.stateDir]: "/private/state" } }).permissions as {
        deny: string[];
      }
    ).deny;
    for (const rule of ["Edit(//private/state/repos/*/*/.git/config)", `Edit(${git}/config)`, "Read(//private/state/passkey.json)", "Edit(//private/state/decisions/**)"]) {
      expect(linked).toContain(rule);
    }
    const manager = (buildSessionSettings({ ...base, role: "manager", sandbox: false, failIfUnavailable: false }).permissions as { deny: string[] }).deny;
    expect(manager.some((rule) => rule.includes("/repos/"))).toBe(false);
  });

  it("turns the worker's sandbox on with no way out, a strict allowlist the owner can extend, and credentials-bound commands excluded", () => {
    const settings = buildSessionSettings({
      ...base,
      role: "worker",
      sandbox: true,
      failIfUnavailable: true,
      allowDomains: ["*.example.com", "github.com"],
      writable: ["~/.gradle"],
    });
    expect(settings.permissions).toMatchObject({ blockWritesOutsideWorkingDirectories: true });
    expect(settings.sandbox).toEqual({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      excludedCommands: [...EXCLUDED_COMMANDS],
      filesystem: { allowWrite: expect.arrayContaining(["~/.npm", "~/.gradle"]) },
      network: { allowedDomains: [...DEFAULT_ALLOWED_DOMAINS, "*.example.com"], strictAllowlist: true },
    });
    expect(DEFAULT_ALLOWED_DOMAINS).toEqual(expect.arrayContaining(["github.com", "api.github.com", "*.githubusercontent.com", "registry.npmjs.org", "pypi.org", "proxy.golang.org", "crates.io"]));
    // Never this machine: a worker must not reach Klyro's own local page and its unsigned routes.
    expect(DEFAULT_ALLOWED_DOMAINS.filter((d) => /localhost|^127\.|^\[?::1|^\*$/.test(d))).toEqual([]);
    // Only the package managers' own caches, never a whole cache folder.
    const writes = (settings.sandbox as { filesystem: { allowWrite: string[] } }).filesystem.allowWrite;
    for (const cache of ["~/.cache/pip", "~/.zuke", "~/.cargo/registry"]) expect(writes).toContain(cache);
    // Never a folder of global commands: a bin written there runs in the owner's shell.
    for (const broad of ["~/.cache", "~/Library/Caches", "~", "~/.yarn", "~/Library/pnpm", "~/.local/share/pnpm"]) expect(writes).not.toContain(broad);
    for (const store of ["~/.yarn/berry/cache", "~/Library/pnpm/store", "~/.local/share/pnpm/store"]) expect(writes).toContain(store);
  });

  it("denies a worker the gh and klyro commands that run code, upload files, reach another host or change the owner's switches", () => {
    const deny = (role: "worker" | "manager") =>
      (buildSessionSettings({ ...base, role, sandbox: role === "worker", failIfUnavailable: true }).permissions as { deny: string[] }).deny;
    for (const rule of [
      "Bash(gh alias *)",
      "Bash(gh extension *)",
      "Bash(gh ext *)",
      "Bash(gh config *)",
      "Bash(gh gist *)",
      "Bash(gh auth *)",
      "Bash(gh api *--hostname*)",
      "Bash(gh * --hostname*)",
      "Bash(klyro track set *)",
      "Bash(klyro away *)",
      "Bash(klyro remote *)",
      "Bash(klyro install*)",
      "Bash(klyro decision *)",
    ]) {
      expect(deny("worker")).toContain(rule);
      expect(deny("manager")).not.toContain(rule);
    }
    // `klyro track list` reads the switches the worker skill needs, from the config folder the sandbox closes.
    expect(deny("worker")).not.toContain("Bash(klyro track *)");
    expect(EXCLUDED_COMMANDS).toContain("klyro track list");
    // With any argument it stays sandboxed.
    expect(EXCLUDED_COMMANDS.filter((c) => c.startsWith("klyro track"))).toEqual(["klyro track list"]);
    // A worker records findings and never dismisses one.
    expect(EXCLUDED_COMMANDS.filter((c) => c.startsWith("klyro finding"))).toEqual(["klyro finding add *"]);
    expect(WORKER_DENY).toContain("Bash(klyro finding dismiss*)");
    // Nor promotes one: that writes the finding's text to GitHub.
    expect(WORKER_DENY).toContain("Bash(klyro finding promote*)");
    expect(EXCLUDED_COMMANDS.some((c) => c.includes("finding promote"))).toBe(false);
    // The whole overlaps command: options before `accept` would slip past a narrower rule.
    expect(WORKER_DENY).toContain("Bash(klyro overlaps*)");
    // Asking for or revoking a standing folder-trust approval is the owner's and the manager's.
    expect(WORKER_DENY).toContain("Bash(klyro repo-trust *)");
    expect(EXCLUDED_COMMANDS.filter((c) => c.includes("repo-trust"))).toEqual([]);
    expect(EXCLUDED_COMMANDS.filter((c) => c.includes("overlaps"))).toEqual([]);
    // Excluded commands name a subcommand, never a whole program, and none of them is denied.
    for (const pattern of EXCLUDED_COMMANDS) {
      expect(pattern.split(" ").length).toBeGreaterThanOrEqual(3);
      expect(WORKER_DENY).not.toContain(`Bash(${pattern})`);
    }
  });

  it("runs the klyro commands of the worker playbook outside the sandbox, which closes Klyro's config and state", () => {
    // Listed here, not read from the skill's text: its wording must never decide
    // what leaves the sandbox. Adding a command needs a security review.
    const commands = ["klyro track list", "klyro brief show", "klyro worker push", "klyro worker fetch", "klyro worker ask", "klyro worker report", "klyro finding add", "klyro remember", "klyro forget", "klyro check scan", "klyro check report"];
    const skill = readFileSync(join(import.meta.dirname, "..", "plugin", "skills", "worker", "SKILL.md"), "utf8");
    for (const command of commands) {
      expect(skill).toContain(command);
      const outside = EXCLUDED_COMMANDS.some((pattern) => (pattern.endsWith(" *") ? `${command} `.startsWith(pattern.slice(0, -1)) : command === pattern));
      expect(outside, command).toBe(true);
    }
  });

  it("gives a manager or the triage the deny rules and their role settings, without a sandbox", () => {
    const manager = buildSessionSettings({ ...base, role: "manager", sandbox: false, failIfUnavailable: false, autoCompactPercent: 50, remoteControl: "owner" });
    expect(Object.keys(manager).sort()).toEqual(["disableAgentView", "env", "permissions"]);
    expect(manager.env).toEqual({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" });
    const triage = buildSessionSettings({ ...base, role: "triage", sandbox: false, failIfUnavailable: false, autoCompactPercent: null, remoteControl: "off" });
    expect(Object.keys(triage).sort()).toEqual(["disableAgentView", "permissions", "remoteControlAtStartup"]);
    expect(triage.remoteControlAtStartup).toBe(false);
  });

  it("adds a worker's role settings beside its deny rules, with the sandbox on or off", () => {
    const worker = { ...base, role: "worker", failIfUnavailable: true, remoteControl: "off" } as const;
    const plain = buildSessionSettings({ ...worker, sandbox: true });
    expect(plain.remoteControlAtStartup).toBe(false);
    expect(plain).not.toHaveProperty("env");
    for (const sandbox of [true, false]) {
      const settings = buildSessionSettings({ ...worker, sandbox, autoCompactPercent: 80 });
      expect((settings.permissions as { deny: string[] }).deny.length).toBeGreaterThan(0);
      expect(settings.remoteControlAtStartup).toBe(false);
      expect(settings.env).toEqual({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "80" });
      if (sandbox) expect(settings.sandbox).toMatchObject({ enabled: true });
      else expect(settings).not.toHaveProperty("sandbox");
    }
  });

  it("keeps every session out of Claude Code's background daemon, whatever the role sets", () => {
    expect(buildBaseSettings({ autoCompactPercent: null, remoteControl: "owner" })).toEqual({ disableAgentView: true });
    for (const role of ["manager", "worker", "triage"] as const) {
      expect(buildSessionSettings({ ...base, role, sandbox: role === "worker", failIfUnavailable: true }).disableAgentView).toBe(true);
    }
  });
});

describe("sandboxReadiness", () => {
  it("refuses the sandbox when Claude Code is too old or its version cannot be read", async () => {
    const at = (stdout: string) => sandboxReadiness("darwin", fakeRunner(() => ({ code: 0, stdout })).run, "claude");
    expect(await at("2.1.336 (Claude Code)")).toMatchObject({ ok: true });
    expect(await at("2.1.200 (Claude Code)")).toEqual({ ok: false, detail: "Claude Code 2.1.200 is older than 2.1.314, which Klyro's sandbox settings need; update it" });
    expect(await at("")).toMatchObject({ ok: false, detail: expect.stringContaining("could not read Claude Code's version") });
  });
});

describe("sandboxSupport", () => {
  it("probes Seatbelt on macOS, and bubblewrap and socat on Linux", async () => {
    expect(await sandboxSupport("darwin", fakeRunner(() => ({ code: 0 })).run)).toMatchObject({ ok: true });
    expect(await sandboxSupport("darwin", fakeRunner(() => ({ code: 1 })).run)).toMatchObject({ ok: false });
    expect(await sandboxSupport("linux", fakeRunner(() => ({ code: 0 })).run)).toMatchObject({ ok: true });
    const noSocat = fakeRunner((program) => (program === "socat" ? undefined : { code: 0 })).run;
    expect(await sandboxSupport("linux", noSocat)).toEqual({ ok: false, detail: expect.stringMatching(/^socat missing/) });
    expect((await sandboxSupport("win32", fakeRunner(() => ({ code: 0 })).run)).ok).toBe(false);
  });

  it("reads Claude Code's version", () => {
    expect(parseClaudeVersion("2.1.336 (Claude Code)")).toEqual([2, 1, 336]);
    expect(parseClaudeVersion("claude")).toBeUndefined();
    expect(versionAtLeast([2, 1, 336], [2, 1, 314])).toBe(true);
    expect(versionAtLeast([2, 1, 300], [2, 1, 314])).toBe(false);
    expect(versionAtLeast([3, 0, 0], [2, 1, 314])).toBe(true);
  });
});
