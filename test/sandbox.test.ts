import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, open, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ownerKeyFile, remoteOwnerKeysFile } from "../src/paths.js";
import {
  sandboxAtStart,
  type SandboxSupport,
  buildSecurityPolicy,
  DEFAULT_ALLOWED_DOMAINS,
  EXCLUDED_COMMANDS,
  FORMER_OUTSIDE_COMMANDS,
  ownMcpAddresses,
  type SessionSettingsInput,
  type BaseSettingsInput,
  sandboxSupport,
  WORKER_DENY,
} from "../src/sessions/sandbox.js";
import { claudeSandboxReadiness, parseClaudeVersion, versionAtLeast } from "../src/runtimes/claude-code/sandbox.js";
import { renderClaudeSettings, statusLineCommand } from "../src/runtimes/claude-code/settings.js";
import { type CheckFileHandle, type CheckFileSystem, isProtectedPath, protectedReadPaths, readCheckFile } from "../src/sessions/protected-paths.js";
import { runProcess } from "../src/exec.js";
import { openedPathOf } from "../src/platform/open-path.js";
import { fakeRunner, rejectionWithin, tempDir } from "./helpers.js";

/** Claude Code's settings for one session, as Klyro renders its policy. */
const buildSessionSettings = (input: SessionSettingsInput) => renderClaudeSettings(buildSecurityPolicy(input));
/** Claude Code's settings for a policy without rules: the sandbox and deny rules off. */
const buildBaseSettings = (input: BaseSettingsInput) => renderClaudeSettings({ role: "worker", ...input, rules: null, sandbox: null });

const base = { stateDir: "/Users/me/.local/state/klyro", configDir: "/Users/me/.config/klyro", allowDomains: [], writable: [], autoCompactPercent: null, remoteControl: "owner", ownMcpAddresses: ownMcpAddresses(6767), stateEntries: [] } as const;
/** What `base` gives every session's settings: Klyro's own MCP addresses. */
const DENIED_MCP = [{ serverUrl: "*://localhost:6767/*" }, { serverUrl: "*://*.ts.net/mcp" }];
/** The status line command of every session but a track author's, for this clone. */
const STATUS_LINE = { type: "command", command: `"\${KLYRO_NODE:-node}" '${join(import.meta.dirname, "..", "dist", "bin.js")}' hook status-line` };

describe("buildSessionSettings", () => {
  it("denies a worker its config folder, which holds the GitHub App key, to read and to edit", () => {
    const deny = (buildSessionSettings({ ...base, role: "worker", sandbox: true, failIfUnavailable: true }).permissions as { deny: string[] }).deny;
    expect(deny).toContain(`Read(/${base.configDir}/**)`);
    expect(deny).toContain(`Edit(/${base.configDir}/**)`);
    // The key lies under a Read and an Edit rule's folder, as Claude Code matches `//<folder>/**`.
    const key = "/Users/me/.config/klyro/github-app.pem";
    const covers = (tool: string) => deny.some((rule) => rule.startsWith(`${tool}(//`) && rule.endsWith("/**)") && key.startsWith(`${rule.slice(tool.length + 2, -4)}/`));
    expect(covers("Read")).toBe(true);
    expect(covers("Edit")).toBe(true);
  });

  it("leaves a worker's handoff folder readable, so its helper agents can read the brief", () => {
    const deny = (buildSessionSettings({ ...base, role: "worker", sandbox: true, failIfUnavailable: true }).permissions as { deny: string[] }).deny;
    // Rules on absolute paths, with `*` for any text but `/` and `**` for any text.
    const rules = deny.filter((rule) => rule.startsWith("Read(//")).map((rule) => new RegExp(`^${rule.slice("Read(/".length, -1).split(/(\\*\\*|\\*)/).map((part) => (part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))).join("")}$`));
    const denied = (path: string) => rules.some((rule) => rule.test(path));
    expect(denied(`${base.stateDir}/handoff/w-o-r-2/brief-o-r-2.md`)).toBe(false);
    expect(denied(`${base.stateDir}/passkey.json`)).toBe(true);
    expect(denied(`${base.stateDir}/decisions/a.json`)).toBe(true);
  });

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
    expect(deny).toContain("Edit(//Users/me/.local/state/klyro/runner-waits.json)");
    // A single leading slash would anchor at the settings file's folder.
    expect(deny.filter((rule) => !rule.startsWith("Bash(")).every((rule) => /^(?:Read|Edit)\((?:~\/|\/\/)/.test(rule))).toBe(true);
  });

  it("keeps every role's Edit tool from the clerk's signals and what the lookout found", () => {
    for (const role of ["manager", "worker", "triage", "track-author"] as const) {
      const settings = buildSessionSettings({ ...base, role, sandbox: true, failIfUnavailable: true });
      for (const file of ["signals.json", "lookout.json"]) expect((settings.permissions as { deny: string[] }).deny, role).toContain(`Edit(//Users/me/.local/state/klyro/${file})`);
    }
  });

  it("keeps every role's Edit tool from the weekly usage, by both names", () => {
    for (const role of ["manager", "worker", "triage", "track-author"] as const) {
      const { deny } = buildSessionSettings({ ...base, role, sandbox: true, failIfUnavailable: true, realPaths: { [base.stateDir]: "/private/state" } }).permissions as { deny: string[] };
      expect(deny.filter((rule) => rule.startsWith("Edit(") && rule.includes("weekly-usage")), role).toEqual([base.stateDir.slice(1), "private/state"].map((dir) => `Edit(//${dir}/weekly-usage.json)`));
    }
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

  it("keeps every role's file tools from the Codex sign-in and from changing the Codex home folder, by both names, and leaves the rest readable", () => {
    const state = base.stateDir.slice(1);
    for (const role of ["manager", "worker", "triage"] as const) {
      const worker = role === "worker";
      const { deny } = buildSessionSettings({ ...base, role, sandbox: worker, failIfUnavailable: worker, realPaths: { [base.stateDir]: "/private/state" } }).permissions as { deny: string[] };
      expect(deny.filter((rule) => rule.includes("/codex-home"))).toEqual([
        ...["Read", "Edit"].flatMap((tool) => [state, "private/state"].map((dir) => `${tool}(//${dir}/codex-home/auth.json)`)),
        ...[state, "private/state"].map((dir) => `Edit(//${dir}/codex-home/**)`),
      ]);
    }
  });

  it("keeps every role's file tools from editing the triage's pull requests, by both names, and a worker from the triage's commands", () => {
    for (const role of ["manager", "worker", "triage"] as const) {
      const worker = role === "worker";
      const { deny } = buildSessionSettings({ ...base, role, sandbox: worker, failIfUnavailable: worker, realPaths: { [base.stateDir]: "/private/state" } }).permissions as { deny: string[] };
      expect(deny.filter((rule) => rule.includes("triage-changes"))).toEqual([base.stateDir.slice(1), "private/state"].map((dir) => `Edit(//${dir}/triage-changes.json)`));
      expect(deny.includes("Bash(klyro triage*)")).toBe(worker);
    }
  });

  it.each(["holds", "triage-standing", "triage-trouble"])("keeps every role's file tools from editing %s.json, by both names", (name) => {
    for (const role of ["manager", "worker", "triage"] as const) {
      const worker = role === "worker";
      const { deny } = buildSessionSettings({ ...base, role, sandbox: worker, failIfUnavailable: worker, realPaths: { [base.stateDir]: "/private/state" } }).permissions as { deny: string[] };
      expect(deny.filter((rule) => rule.includes(`/${name}.json`))).toEqual([base.stateDir.slice(1), "private/state"].map((dir) => `Edit(//${dir}/${name}.json)`));
    }
  });

  it("keeps every role's file tools from editing what the triage was told of failures on main, by both names", () => {
    for (const role of ["manager", "worker", "triage"] as const) {
      const worker = role === "worker";
      const { deny } = buildSessionSettings({ ...base, role, sandbox: worker, failIfUnavailable: worker, realPaths: { [base.stateDir]: "/private/state" } }).permissions as { deny: string[] };
      expect(deny.filter((rule) => rule.includes("main-failures"))).toEqual([base.stateDir.slice(1), "private/state"].map((dir) => `Edit(//${dir}/main-failures.json)`));
    }
  });

  it("keeps every role's file tools from editing the repo memory, by both names, and leaves it readable", () => {
    const state = base.stateDir.slice(1);
    for (const role of ["manager", "worker", "triage"] as const) {
      const deny = (buildSessionSettings({ ...base, role, sandbox: role === "worker", failIfUnavailable: role === "worker" }).permissions as { deny: string[] }).deny;
      expect(deny).toContain(`Edit(//${state}/memory/**)`);
      // The public copies owner rulings are checked against sit in that folder; the key files stay unreadable.
      for (const copy of [ownerKeyFile(base.stateDir), remoteOwnerKeysFile(base.stateDir)]) expect(copy.startsWith(`/${state}/memory/`), copy).toBe(true);
      for (const file of ["passkey.json", "remote-keys.json"]) expect(deny).toContain(`Read(//${state}/${file})`);
      expect(deny.some((rule) => rule.startsWith("Read(") && rule.includes("/memory"))).toBe(false);
      const linked = (
        buildSessionSettings({ ...base, role, sandbox: false, failIfUnavailable: false, realPaths: { [base.stateDir]: "/private/state" } }).permissions as { deny: string[] }
      ).deny;
      for (const dir of [state, "private/state"]) expect(linked).toContain(`Edit(//${dir}/memory/**)`);
    }
  });

  it("keeps every role's file tools from writing a Linear brief review receipt, by both names", () => {
    const state = base.stateDir.slice(1);
    for (const role of ["manager", "worker", "triage"] as const) {
      const { deny } = buildSessionSettings({ ...base, role, sandbox: false, failIfUnavailable: false, realPaths: { [base.stateDir]: "/private/state" } }).permissions as { deny: string[] };
      for (const dir of [state, "private/state"]) expect(deny).toContain(`Edit(//${dir}/cache/linear-reviews/**)`);
    }
  });

  it("keeps every role's file tools out of the sign-in store, and a worker from running klyro identity", () => {
    const state = base.stateDir.slice(1);
    for (const role of ["manager", "worker", "triage"] as const) {
      const deny = (buildSessionSettings({ ...base, role, sandbox: role === "worker", failIfUnavailable: role === "worker" }).permissions as { deny: string[] }).deny;
      expect(deny).toContain(`Read(//${state}/identity/**)`);
      expect(deny).toContain(`Edit(//${state}/identity/**)`);
    }
    expect(WORKER_DENY).toEqual(expect.arrayContaining(["klyro identity*", "*dist/bin.js identity*", "env * klyro identity*"]));
  });

  it("keeps every role's file tools from reading or changing a draft, also by the state folder's real name", () => {
    for (const role of ["manager", "worker", "triage"] as const) {
      const { deny } = buildSessionSettings({ ...base, role, sandbox: role === "worker", failIfUnavailable: role === "worker", realPaths: { [base.stateDir]: "/private/state" } }).permissions as { deny: string[] };
      for (const dir of [base.stateDir, "/private/state"]) {
        const file = `${dir}/drafts/dr-00000000/draft.json`;
        for (const tool of ["Read", "Edit"]) {
          const covering = deny.filter((rule) => rule.startsWith(`${tool}(//`) && rule.endsWith("/**)") && file.startsWith(`${rule.slice(tool.length + 2, -4)}/`));
          expect(covering, `${role}: ${tool} ${file}`).toEqual([`${tool}(/${dir}/drafts/**)`]);
        }
      }
    }
  });

  it("runs klyro remember outside a worker's sandbox and keeps klyro recall inside it", () => {
    expect(EXCLUDED_COMMANDS).toContain("klyro remember *");
    expect(EXCLUDED_COMMANDS.some((c) => c.startsWith("klyro recall"))).toBe(false);
  });

  it("runs klyro forget outside a worker's sandbox, as it writes the repo memory", () => {
    expect(EXCLUDED_COMMANDS).toContain("klyro forget *");
  });

  it("runs klyro helper outside a worker's sandbox, and no broader klyro pattern", () => {
    expect(EXCLUDED_COMMANDS.filter((c) => /^klyro (?:h|\*)/.test(c))).toEqual(["klyro helper *"]);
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
    expect(DEFAULT_ALLOWED_DOMAINS).toEqual([
      "github.com",
      "api.github.com",
      "codeload.github.com",
      "*.githubusercontent.com",
      "registry.npmjs.org",
      "registry.yarnpkg.com",
      "pypi.org",
      "files.pythonhosted.org",
      "crates.io",
      "index.crates.io",
      "static.crates.io",
      "proxy.golang.org",
      "sum.golang.org",
    ]);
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
      "Bash(klyro track name *)",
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
    expect(WORKER_DENY).toContain("klyro finding dismiss*");
    // Nor promotes one: that writes the finding's text to GitHub.
    expect(WORKER_DENY).toContain("klyro finding promote*");
    expect(EXCLUDED_COMMANDS.some((c) => c.includes("finding promote"))).toBe(false);
    // Nor links one to a ticket or releases it: its merge would close the finding.
    for (const rule of ["klyro finding take*", "klyro finding release*"]) expect(WORKER_DENY).toContain(rule);
    // The whole overlaps command: options before `accept` would slip past a narrower rule.
    expect(WORKER_DENY).toContain("klyro overlaps*");
    // Asking for or revoking a standing folder-trust approval is the owner's and the manager's.
    expect(WORKER_DENY).toContain("klyro repo-trust *");
    expect(EXCLUDED_COMMANDS.filter((c) => c.includes("repo-trust"))).toEqual([]);
    expect(EXCLUDED_COMMANDS.filter((c) => c.includes("overlaps"))).toEqual([]);
    // Excluded commands name a subcommand, never a whole program, and none of them is denied.
    for (const pattern of EXCLUDED_COMMANDS) {
      expect(pattern.split(" ").length).toBeGreaterThanOrEqual(3);
      expect(WORKER_DENY).not.toContain(pattern);
    }
  });

  it("takes no gh call out of the sandbox", () => {
    // Claude Code's Bash rule syntax: a `*` matches any text, spaces included; a trailing ` *` also matches the bare command.
    const outside = (command: string) =>
      EXCLUDED_COMMANDS.some((pattern) => {
        const body = pattern.split("*").map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
        return new RegExp(`^${body}$`, "s").test(command) || (pattern.endsWith(" *") && command === pattern.slice(0, -2));
      });
    // The matcher finds a listed command, so a false below is no accident of it.
    expect(outside("klyro change view o/r#5 --body")).toBe(true);
    expect(EXCLUDED_COMMANDS.filter((c) => /^gh(?: |$)/.test(c))).toEqual([]);
    // One call of each form a Klyro command took the place of.
    const former = [
      "gh pr view 5 --json body", "gh run view --job 7 --log-failed",
      "gh pr list --repo o/r", "gh pr create --head klyro/2 --title x --body-file b.md", "gh pr edit 5 --body-file b.md", "gh pr ready 5", "gh pr checks 5", "gh pr comment 5 --body-file b.md", "gh pr diff 5", "gh pr status",
      "gh issue view 2 --comments", "gh issue list", "gh issue create --repo o/r --title x --body-file issue.md",
      "gh run list", "gh run rerun 7 --failed", "gh run watch 7 --interval 60", "gh repo view o/r",
      "gh api graphql -F query=@q.graphql", "gh api repos/o/r/pulls/2/reviews --paginate", "gh api --paginate repos/o/r/pulls/2/reviews", "gh api /repos/o/r/pulls",
    ];
    expect(former).toHaveLength(FORMER_OUTSIDE_COMMANDS.length);
    FORMER_OUTSIDE_COMMANDS.forEach((entry, i) => expect(`${former[i]} `.startsWith(entry.slice(0, -1)), entry).toBe(true));
    for (const command of former) expect(outside(command), command).toBe(false);
    expect(FORMER_OUTSIDE_COMMANDS.filter((c) => EXCLUDED_COMMANDS.includes(c))).toEqual([]);
    for (const command of [
      "gh event listen",
      "gh run download 1 --dir out",
      "gh release view",
      "gh --version",
      "gh api user",
      "gh api --paginate user",
      "gh api -X POST repos/o/r/issues",
      "gh issue delete 2",
      "gh issue transfer 2 o/other",
      "gh alias set co 'pr checkout'",
      "gh extension install o/gh-x",
      "gh auth token",
      "gh config get oauth_token",
      "gh gist create notes.txt",
    ]) {
      expect(outside(command), command).toBe(false);
    }
    for (const broad of ["gh *", "gh api *", "gh issue *", "gh run *", "gh api --paginate *"]) expect(EXCLUDED_COMMANDS).not.toContain(broad);
    // Still refused, sandboxed or not.
    for (const rule of ["gh alias *", "gh extension *", "gh ext *", "gh config *", "gh gist *", "gh auth *", "gh api *--hostname*", "gh * --hostname*"]) {
      expect(WORKER_DENY).toContain(rule);
    }
  });

  it("runs the klyro commands of the worker playbook outside the sandbox, which closes Klyro's config and state", () => {
    // Listed here, not read from the skill's text: its wording must never decide
    // what leaves the sandbox. Adding a command needs a security review.
    const commands = ["klyro track list", "klyro brief show", "klyro worker push", "klyro worker fetch", "klyro worker ask", "klyro worker report", "klyro worker artifact", "klyro finding add", "klyro remember", "klyro forget", "klyro check scan", "klyro check report"];
    const skill = readFileSync(join(import.meta.dirname, "..", "plugin", "skills", "worker", "SKILL.md"), "utf8");
    const outside = (command: string) => EXCLUDED_COMMANDS.some((pattern) => (pattern.endsWith(" *") ? `${command} `.startsWith(pattern.slice(0, -1)) : command === pattern));
    for (const command of commands) {
      expect(skill).toContain(command);
      expect(outside(command), command).toBe(true);
    }
    // The brief goes to a file for the reviewer helpers with --save, still as the excluded command.
    expect(skill).toContain("klyro brief show <ticket> --save");
    expect(outside("klyro brief show o/r#2 --save")).toBe(true);
  });

  it("keeps the reads that are not a worker's inside the sandbox, where they have no sign-in", () => {
    // As the runtime matches: a `*` stands for any text, and " *" also for no arguments.
    const covers = (pattern: string, command: string) =>
      new RegExp(`^${pattern.split("*").map((text) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(command) || pattern === `${command} *`;
    for (const command of ["klyro change repo", "klyro change repo o/r", "klyro change repo o/r --json", "klyro ticket text o/r#2"]) {
      expect(EXCLUDED_COMMANDS.filter((pattern) => covers(pattern, command)), command).toEqual([]);
    }
    expect(EXCLUDED_COMMANDS.filter((pattern) => covers(pattern, "klyro change list o/r#2"))).toEqual(["klyro change list *"]);
  });

  it("runs only the six reads and seven writes of klyro change outside the sandbox, each by name", () => {
    expect(EXCLUDED_COMMANDS.filter((c) => c.startsWith("klyro change"))).toEqual(["klyro change view *", "klyro change checks *", "klyro change list *", "klyro change open *", "klyro change edit *", "klyro change ready *", "klyro change rerun *", "klyro change comment *", "klyro change threads *", "klyro change reply *", "klyro change resolve *", "klyro change reviews *", "klyro change comments *"]);
    const outside = (command: string) => EXCLUDED_COMMANDS.some((pattern) => (pattern.endsWith(" *") ? `${command} `.startsWith(pattern.slice(0, -1)) : command === pattern));
    const denied = (command: string) =>
      WORKER_DENY.some((pattern) => new RegExp(`^${pattern.split("*").map((text) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(command));
    for (const listed of ["klyro change view o/r#10", "klyro change checks o/r#10", "klyro change list o/r#2", "klyro change open --title x --body-file b.md", "klyro change edit", "klyro change edit --title x --body-file b.md", "klyro change ready", "klyro change ready o/r#10", "klyro change rerun", "klyro change rerun o/r#10", "klyro change comment", "klyro change comment --body-file b.md", "klyro change threads o/r#10 --all", "klyro change reply PRRT_a --body-file b.md", "klyro change resolve PRRT_a", "klyro change reviews o/r#10", "klyro change reviews o/r#10 --json", "klyro change comments o/r#10", "klyro change comments o/r#10 --json"]) {
      expect(outside(listed), listed).toBe(true);
      expect(denied(listed), listed).toBe(false);
    }
    expect(outside("klyro change")).toBe(false);
    // The matcher does match what is denied.
    expect(denied("klyro track set o/r#1 autoMerge true")).toBe(true);
    expect(denied("klyro track name o/r#1 x")).toBe(true);
    expect(denied("klyro ticket block o/r#2 --by o/r#3")).toBe(true);
    expect(denied("klyro track list")).toBe(false);
  });

  it("gives a manager or the triage the deny rules and their role settings, without a sandbox", () => {
    const manager = buildSessionSettings({ ...base, role: "manager", sandbox: false, failIfUnavailable: false, autoCompactPercent: 50, remoteControl: "owner" });
    expect(Object.keys(manager).sort()).toEqual(["deniedMcpServers", "disableAgentView", "env", "permissions", "promptSuggestionEnabled", "statusLine"]);
    expect(manager.env).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" });
    const triage = buildSessionSettings({ ...base, role: "triage", sandbox: false, failIfUnavailable: false, autoCompactPercent: null, remoteControl: "off" });
    expect(Object.keys(triage).sort()).toEqual(["deniedMcpServers", "disableAgentView", "env", "permissions", "promptSuggestionEnabled", "remoteControlAtStartup", "statusLine"]);
    expect(triage.env).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false" });
    expect(triage.remoteControlAtStartup).toBe(false);
  });

  it("adds a worker's role settings beside its deny rules, with the sandbox on or off", () => {
    const worker = { ...base, role: "worker", failIfUnavailable: true, remoteControl: "off" } as const;
    const plain = buildSessionSettings({ ...worker, sandbox: true });
    expect(plain.remoteControlAtStartup).toBe(false);
    expect(plain.env).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false" });
    for (const sandbox of [true, false]) {
      const settings = buildSessionSettings({ ...worker, sandbox, autoCompactPercent: 80 });
      expect((settings.permissions as { deny: string[] }).deny.length).toBeGreaterThan(0);
      expect(settings.remoteControlAtStartup).toBe(false);
      expect(settings.env).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "80" });
      if (sandbox) expect(settings.sandbox).toMatchObject({ enabled: true });
      else expect(settings).not.toHaveProperty("sandbox");
    }
  });

  it("keeps every session out of Claude Code's background daemon, whatever the role sets", () => {
    expect(buildBaseSettings({ autoCompactPercent: null, remoteControl: "owner", ownMcpAddresses: base.ownMcpAddresses })).toEqual({
      disableAgentView: true,
      promptSuggestionEnabled: false,
      statusLine: STATUS_LINE,
      deniedMcpServers: DENIED_MCP,
      env: { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false" },
    });
    for (const role of ["manager", "worker", "triage"] as const) {
      expect(buildSessionSettings({ ...base, role, sandbox: role === "worker", failIfUnavailable: true }).disableAgentView).toBe(true);
    }
  });
});

describe("Klyro's own MCP addresses", () => {
  it("are the two entries of every role's settings, with the sandbox on, off, guard-only or without rules, on the configured port", () => {
    for (const port of [6767, 7171]) {
      const own = { ownMcpAddresses: ownMcpAddresses(port) };
      const entries = [{ serverUrl: `*://localhost:${port}/*` }, { serverUrl: "*://*.ts.net/mcp" }];
      expect(buildBaseSettings({ autoCompactPercent: null, remoteControl: "owner", ...own }).deniedMcpServers).toEqual(entries);
      for (const role of ["manager", "worker", "triage"] as const) {
        for (const sandbox of [true, false]) {
          expect(buildSessionSettings({ ...base, ...own, role, sandbox, failIfUnavailable: sandbox }).deniedMcpServers, `${role}, sandbox ${sandbox}`).toEqual(entries);
        }
      }
    }
  });
});

describe("the status line", () => {
  it("is Klyro's command for a manager, a worker and the triage, with the sandbox on, off or without rules, and none for a track author", () => {
    for (const role of ["manager", "worker", "triage"] as const) {
      for (const sandbox of [true, false]) {
        expect(buildSessionSettings({ ...base, role, sandbox, failIfUnavailable: sandbox }).statusLine, `${role}, sandbox ${sandbox}`).toEqual(STATUS_LINE);
      }
      const { autoCompactPercent, remoteControl } = base;
      expect(renderClaudeSettings({ role, autoCompactPercent, remoteControl, ownMcpAddresses: base.ownMcpAddresses, rules: null, sandbox: null }).statusLine, role).toEqual(STATUS_LINE);
    }
    expect(buildSessionSettings({ ...base, role: "track-author", sandbox: true, failIfUnavailable: true })).not.toHaveProperty("statusLine");
  });

  it("names a clone whose path holds a space and a single quote, for /bin/sh", async () => {
    const clone = join(await tempDir(), "the owner's clone");
    await mkdir(join(clone, "dist"), { recursive: true });
    await writeFile(join(clone, "dist", "bin.js"), "console.log(JSON.stringify(process.argv.slice(1)));\n");
    const run = (env: Record<string, string>) => JSON.parse(execFileSync("/bin/sh", ["-c", statusLineCommand(clone)], { env, encoding: "utf8" })) as string[];
    expect(run({ KLYRO_NODE: process.execPath }).slice(1)).toEqual(["hook", "status-line"]);
    expect(await realpath(run({ KLYRO_NODE: process.execPath })[0] ?? "")).toBe(await realpath(join(clone, "dist", "bin.js")));
  });
});

describe("prompt suggestions", () => {
  it("turns Claude Code's prompt suggestions off in every session, by setting and by variable, beside the auto-compact override", () => {
    for (const autoCompactPercent of [null, 70] as const) {
      const extra = autoCompactPercent === null ? {} : { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70" };
      const settingsList = [
        buildBaseSettings({ autoCompactPercent, remoteControl: "owner", ownMcpAddresses: base.ownMcpAddresses }),
        ...(["manager", "worker", "triage"] as const).flatMap((role) =>
          [true, false].map((sandbox) => buildSessionSettings({ ...base, role, sandbox, failIfUnavailable: sandbox, autoCompactPercent })),
        ),
      ];
      for (const settings of settingsList) {
        expect(settings.promptSuggestionEnabled).toBe(false);
        expect(settings.env).toEqual({ CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false", ...extra });
      }
    }
  });
});

describe("claudeSandboxReadiness", () => {
  it("refuses the sandbox when Claude Code is too old or its version cannot be read", async () => {
    const at = (stdout: string) => claudeSandboxReadiness("darwin", fakeRunner(() => ({ code: 0, stdout })).run, "claude");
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

describe("sandboxAtStart", () => {
  const NO = { ok: false, detail: "it did not hold" } as const;
  const start = (role: "worker" | "track-author", support: SandboxSupport, { enabled = true, whenUnavailable = "guard-only" as "guard-only" | "refuse", capable = true, sandboxRequired = false } = {}) =>
    sandboxAtStart(role, { enabled, whenUnavailable }, { capabilities: new Set(capable ? (["os-sandbox"] as const) : []), security: { sandboxRequired } }, async () => support);

  it("never lets a track author start without the sandbox under guard-only, as it lets a worker", async () => {
    expect(await start("worker", NO)).toEqual({ kind: "without" });
    expect(await start("track-author", NO)).toEqual({ kind: "required", detail: NO.detail });
  });

  it("refuses a worker whose runtime needs the sandbox, whose model server failed, or under refuse", async () => {
    expect(await start("worker", NO, { sandboxRequired: true })).toEqual({ kind: "required", detail: NO.detail });
    expect(await start("worker", { ...NO, cause: "model-server" }, { sandboxRequired: true })).toEqual({ kind: "model-server", detail: NO.detail });
    expect(await start("worker", NO, { whenUnavailable: "refuse" })).toEqual({ kind: "refused", detail: NO.detail });
  });

  it("does not ask the machine when the setting is off or the runtime has no sandbox", async () => {
    const support = () => expect.fail("the machine was asked");
    const runtime = (capable: boolean) => ({ capabilities: new Set(capable ? (["os-sandbox"] as const) : []), security: {} });
    expect(await sandboxAtStart("worker", { enabled: false, whenUnavailable: "refuse" }, runtime(true), support)).toEqual({ kind: "off" });
    expect(await sandboxAtStart("worker", { enabled: true, whenUnavailable: "refuse" }, runtime(false), support)).toEqual({ kind: "without" });
  });
});

describe("protectedReadPaths", () => {
  const realPaths = { "/Users/me/.local/state/klyro": "/Volumes/data/klyro-state", "/Users/me/.config/klyro": "/Volumes/data/klyro-config" };
  // No path in these tests exists, so nothing resolves and the given home stands.
  const realpath = async (path: string): Promise<string> => {
    throw Object.assign(new Error(`no ${path}`), { code: "ENOENT" });
  };

  it("covers every Read deny rule the sessions get", async () => {
    const settings = buildSessionSettings({ ...base, role: "worker", sandbox: true, failIfUnavailable: true, realPaths });
    const deny = (settings.permissions as { deny: string[] }).deny;
    const list = await protectedReadPaths({ stateDir: base.stateDir, configDir: base.configDir, home: "/Users/me", realPaths, realpath });
    expect(isProtectedPath(`${base.configDir}/linear.key`, list, "linux")).toBe(true);
    expect(isProtectedPath("/Volumes/data/klyro-config/linear.key", list, "linux")).toBe(true);
    const reads = deny.filter((rule) => rule.startsWith("Read("));
    expect(reads.length).toBeGreaterThan(0);
    for (const rule of reads) {
      const pattern = rule.slice("Read(".length, -1).replace(/\/\*\*$/, "");
      const path = pattern.startsWith("~/") ? `/Users/me/${pattern.slice(2)}` : pattern.slice(1);
      expect(isProtectedPath(path, list, "linux"), rule).toBe(true);
    }
  });

  it("holds the given and the real form of the state and config folders, and leaves out what is only kept from edits", async () => {
    const list = await protectedReadPaths({ stateDir: base.stateDir, configDir: base.configDir, home: "/Users/me", realPaths, realpath });
    expect(list).toEqual(expect.arrayContaining(["/Users/me/.local/state/klyro/passkey.json", "/Volumes/data/klyro-state/passkey.json", "/Users/me/.config/klyro", "/Volumes/data/klyro-config"]));
    for (const path of ["/Users/me/.local/state/klyro/overlaps.json", "/Users/me/.local/state/klyro/runner-waits.json", "/Users/me/.local/state/klyro/memory/o.json", "/Users/me/.npmrc", "/Users/me/.local/state/klyro/worktrees/o/r/1/f.json"]) {
      expect(isProtectedPath(path, list, "linux"), path).toBe(false);
    }
  });

  it("adds each credential path's real form and the credentials under the home's real path", async () => {
    const real = async (path: string): Promise<string> => {
      if (path === "/home/me") return "/data/home/me";
      if (path === "/home/me/.ssh") return "/home/me/dotfiles/ssh";
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    };
    const list = await protectedReadPaths({ stateDir: "/s", configDir: "/c", home: "/home/me", realpath: real });
    expect(list).toEqual(expect.arrayContaining(["/home/me/.ssh", "/home/me/dotfiles/ssh", "/data/home/me/.ssh", "/data/home/me/.config/gh"]));
    expect(isProtectedPath("/home/me/dotfiles/ssh/id_x", list, "linux")).toBe(true);
    expect(isProtectedPath("/home/me/dotfiles/sshx/id_x", list, "linux")).toBe(false);
  });

  it("holds what is in OpenCode's folders, and not a folder beside them or its program", async () => {
    const list = await protectedReadPaths({ stateDir: base.stateDir, configDir: base.configDir, home: "/Users/me", realPaths, realpath });
    expect(isProtectedPath("/Users/me/.local/share/opencode/opencode.db-wal", list, "linux")).toBe(true);
    for (const path of ["/Users/me/.local/share/opencode-notes", "/Users/me/.opencode/bin/opencode"]) {
      expect(isProtectedPath(path, list, "linux"), path).toBe(false);
    }
  });

  it("ignores letter case only on darwin", () => {
    expect(isProtectedPath("/Users/Me/.SSH/id", ["/Users/me/.ssh"], "darwin")).toBe(true);
    expect(isProtectedPath("/Users/Me/.SSH/id", ["/Users/me/.ssh"], "linux")).toBe(false);
    expect(isProtectedPath("/System/Volumes/Data/Users/me/.ssh/id", ["/Users/me/.ssh"], "darwin")).toBe(true);
    expect(isProtectedPath("/Users/me/.ssh/id", ["/System/Volumes/Data/Users/me/.ssh"], "darwin")).toBe(true);
    expect(isProtectedPath("/System/Volumes/Database/x", ["/x"], "darwin")).toBe(false);
  });
});

describe("readCheckFile", () => {
  const list = ["/s/decisions", "/s/passkey.json"];
  const failing = (code: string) => async (): Promise<string> => {
    throw Object.assign(new Error(code), { code });
  };
  const unused = async (): Promise<never> => {
    throw new Error("must not be reached");
  };
  const fsWith = (over: Partial<CheckFileSystem>): CheckFileSystem => ({ realpath: unused, lstat: unused, open: unused, stat: unused, ...over });

  it("refuses a protected path whose real path cannot be read, and names why a plain one fails", async () => {
    await expect(readCheckFile("/s/decisions/d.json", list, fsWith({ realpath: failing("EACCES") }), "linux")).rejects.toThrow(/is a protected Klyro or credential path/);
    await expect(readCheckFile("/w/missing.json", list, fsWith({ realpath: failing("ENOENT") }), "linux")).rejects.toThrow("/w/missing.json does not exist");
    await expect(readCheckFile("/w/closed.json", list, fsWith({ realpath: failing("EACCES") }), "linux")).rejects.toThrow("/w/closed.json could not be opened (EACCES)");
  });

  const entry = (kind: "file" | "folder" | "link", ino: number) => ({ isFile: () => kind === "file", isDirectory: () => kind === "folder", isSymbolicLink: () => kind === "link", dev: 1, ino });

  function swapping(second: string, ino: number, checkedIno = 1, folder: (call: number) => ReturnType<typeof entry> = () => entry("folder", 9)): CheckFileSystem {
    let calls = 0;
    let folderCalls = 0;
    const handle: CheckFileHandle = {
      stat: async () => ({ isFile: () => true, nlink: 1, size: 2, dev: 1, ino: 1, uid: 501, mode: 0o100600 }),
      read: async () => ({ bytesRead: 0 }),
      close: async () => undefined,
    };
    return {
      realpath: async (path) => {
        calls += 1;
        return calls === 1 ? path : second;
      },
      lstat: async (path) => {
        if (path === "/w") return folder((folderCalls += 1));
        return path === "/" ? entry("folder", 2) : entry("file", checkedIno);
      },
      open: async () => handle,
      stat: async () => ({ dev: 1, ino }),
    };
  }

  it("refuses a file swapped between the check and the read", async () => {
    await expect(readCheckFile("/w/f.json", list, swapping("/w/other.json", 1), "linux")).rejects.toThrow("/w/f.json changed while Klyro read it");
    await expect(readCheckFile("/w/f.json", list, swapping("/w/f.json", 2), "linux")).rejects.toThrow("/w/f.json changed while Klyro read it");
    // A folder in the path swapped between the check and the open: the opened file is not the checked one.
    await expect(readCheckFile("/w/f.json", list, swapping("/w/f.json", 1, 3), "linux")).rejects.toThrow("/w/f.json changed while Klyro read it");
    expect(await readCheckFile("/w/f.json", list, swapping("/w/f.json", 1), "linux")).toBe("");
  });

  it("refuses a file under a folder that is a symlink, or that was swapped during the open", async () => {
    await expect(readCheckFile("/w/f.json", list, swapping("/w/f.json", 1, 1, () => entry("link", 9)), "linux")).rejects.toThrow("/w/f.json changed while Klyro read it");
    // The folder is a real one before the open and another one after it.
    await expect(readCheckFile("/w/f.json", list, swapping("/w/f.json", 1, 1, (call) => entry("folder", call === 1 ? 9 : 10)), "linux")).rejects.toThrow("/w/f.json changed while Klyro read it");
    await expect(readCheckFile("/w/f.json", list, swapping("/w/f.json", 1, 1, (call) => (call === 1 ? entry("folder", 9) : entry("link", 9))), "linux")).rejects.toThrow("/w/f.json changed while Klyro read it");
  });

  it("refuses a handle the platform says names another path", async () => {
    const elsewhere = { ...swapping("/w/f.json", 1), openedPath: async () => "/home/u/.ssh/id_x" };
    await expect(readCheckFile("/w/f.json", list, elsewhere, "linux")).rejects.toThrow("/w/f.json changed while Klyro read it");
    const same = { ...swapping("/w/f.json", 1), openedPath: async () => "/w/f.json" };
    expect(await readCheckFile("/w/f.json", list, same, "linux")).toBe("");
  });

  it("asks the OS which path an open file names only on Linux", async () => {
    const file = join(await realpath(await tempDir()), "f.json");
    await writeFile(file, "{}");
    const handle = await open(file, "r");
    try {
      expect(await openedPathOf(handle.fd, "darwin")).toBeUndefined();
      if (process.platform === "linux") expect(await openedPathOf(handle.fd, "linux")).toBe(file);
    } finally {
      await handle.close();
    }
  });

  it("refuses a FIFO at once instead of waiting on it", async () => {
    const dir = await tempDir();
    const fifo = join(dir, "fifo");
    expect((await runProcess("mkfifo", [fifo])).code).toBe(0);
    // Only the read is timed: one that waited on the FIFO would never return.
    expect(await rejectionWithin(readCheckFile(fifo, []), 1000)).toMatch(/is not a regular file/);
  });
});
