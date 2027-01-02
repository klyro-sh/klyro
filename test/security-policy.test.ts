import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { CREDENTIAL_SEGMENT } from "../src/plugin/hooks.js";
import { renderClaudeSettings } from "../src/runtimes/claude-code/settings.js";
import { RUNTIME_KINDS } from "../src/runtimes/types.js";
import { resolveRuntime } from "../src/runtimes/index.js";
import { CREDENTIAL_PATHS } from "../src/sessions/protected-paths.js";
import { buildSecurityPolicy, ownMcpAddresses } from "../src/sessions/sandbox.js";
import { type SessionServiceDeps, sessionSettingsJson, settingsBytes } from "../src/sessions/service.js";
import { MINIMAL_ENTRIES } from "./runtime-names.js";

/**
 * Claude Code's settings for every role and option, byte for byte. The
 * hashes, and the JSON in test/fixtures/claude-settings/, were produced by
 * the builders at commit 2625d09 (`buildSessionSettings` and
 * `buildBaseSettings` in src/sessions/sandbox.ts, before klyro-sh/klyro#260
 * split them into a policy and a renderer), never by this code.
 */
const BASE_COMMIT_SHA256: Readonly<Record<string, string>> = {
  manager: "18786237e15f2bb6ae34892dbf7d2e6a34cefb7ba68d0b5242b428f273e3be6d",
  triage: "d60832955e3fd50c30ccd3f153b0c27fb570748960468e7752b00473a6ff729b",
  "worker-sandbox": "5d335560e85f53c03fe632c6574eb825faed312ec7878f5fee9423aac48a1d8f",
  "worker-guard-only": "03e9889f498deab75780a0f45f1557c8af45d4344f379b8cc8ed30b7217e7047",
  "sandbox-off": "2312bab4dd62e770195d26c9eed2d0a161f70b3de2af484cd4be585ef0dd63c8",
  "manager-remote-off": "8a225ce76e72fadf3240fbc2beb984ed109baeea31d3b395594263ce1c1cd303",
  symlink: "feabb39b286bec1db5d30c9500837f7d833b0041d47201901c8bb0747f56e519",
  extras: "335a494fd533de176c49e7c8a4be4dfd2a58c1380b5052419c641e5ff7c4d9ac",
};

/**
 * Every `excludedCommands` entry added since that commit, each after the entry
 * it follows. The fixtures stay the base commit's own output, so a new entry
 * fails here until it is listed, and each one needs a security review.
 */
const ADDED_EXCLUDED: ReadonlyArray<readonly [after: string, added: string]> = [
  ["klyro forget *", "klyro helper *"],
  ["klyro track list", "klyro change view *"],
  ["klyro change view *", "klyro change checks *"],
  ["klyro change checks *", "klyro change list *"],
  ["klyro change list *", "klyro change open *"],
  ["klyro change open *", "klyro change edit *"],
  ["klyro change edit *", "klyro change ready *"],
  ["klyro change ready *", "klyro change rerun *"],
  ["klyro change rerun *", "klyro change comment *"],
  ["klyro change comment *", "klyro change threads *"],
  ["klyro change threads *", "klyro change reply *"],
  ["klyro change reply *", "klyro change resolve *"],
  ["klyro change resolve *", "klyro change reviews *"],
  ["klyro change reviews *", "klyro change comments *"],
];

/** Every `excludedCommands` entry of that commit removed since, kept apart from the fixtures as ADDED_EXCLUDED is. */
const REMOVED_EXCLUDED: readonly string[] = [
  "gh pr view *",
  "gh run view *",
  "gh pr list *",
  "gh pr create *",
  "gh pr edit *",
  "gh pr ready *",
  "gh pr checks *",
  "gh pr comment *",
  "gh pr diff *",
  "gh pr status *",
  "gh issue view *",
  "gh issue list *",
  "gh run list *",
  "gh run rerun *",
  "gh run watch *",
  "gh repo view *",
  "gh api graphql *",
  "gh api repos/*",
  "gh api /repos/*",
];

/**
 * Every credential file added since that commit, each after the one it
 * follows. A file adds four deny rules: `Read` and `Edit`, each for the path
 * and for what is inside it.
 */
const ADDED_CREDENTIALS: ReadonlyArray<readonly [after: string, added: string]> = [
  ["~/.terraform.d/credentials.tfrc.json", "~/Library/Keychains"],
  ["~/.claude/.credentials.json", "~/.codex/auth.json"],
  ["~/.codex/auth.json", "~/.pi/agent/auth.json"],
  ["~/.pi/agent/auth.json", "~/.local/share/rec/clients/pi/user/auth.json"],
  ["~/.local/share/rec/clients/pi/user/auth.json", "~/.local/share/opencode"],
  ["~/.local/share/opencode", "~/.local/state/opencode"],
  ["~/.local/state/opencode", "~/.config/opencode"],
  ["~/.config/opencode", "~/.local/share/opentunnel"],
];

/** Every worker deny rule added since that commit, each after the rule it follows, kept apart from the fixtures as ADDED_EXCLUDED is. */
const ADDED_DENY: ReadonlyArray<readonly [after: string, added: string]> = [
  ["Bash(klyro track set *)", "Bash(klyro track name *)"],
  ["Bash(klyro finding promote*)", "Bash(klyro finding take*)"],
  ["Bash(klyro finding take*)", "Bash(klyro finding release*)"],
  ["Bash(klyro ticket *)", "Bash(klyro triage*)"],
  ["Bash(env * klyro identity*)", "Bash(klyro secret*)"],
  ["Bash(klyro secret*)", "Bash(*dist/bin.js secret*)"],
  ["Bash(*dist/bin.js secret*)", "Bash(env * klyro secret*)"],
  ["Bash(env * klyro secret*)", "Bash(klyro env*)"],
  ["Bash(klyro env*)", "Bash(*dist/bin.js env*)"],
  ["Bash(*dist/bin.js env*)", "Bash(env * klyro env*)"],
  ["Bash(env * klyro env*)", "Bash(klyro draft*)"],
  ["Bash(klyro draft*)", "Bash(*dist/bin.js draft*)"],
  ["Bash(*dist/bin.js draft*)", "Bash(env * klyro draft*)"],
  ["Bash(env * klyro draft*)", "Bash(klyro linear*)"],
  ["Bash(klyro linear*)", "Bash(*dist/bin.js linear*)"],
  ["Bash(*dist/bin.js linear*)", "Bash(env * klyro linear*)"],
  ["Bash(env * klyro linear*)", "Bash(klyro push*)"],
  ["Bash(klyro push*)", "Bash(*dist/bin.js push*)"],
  ["Bash(*dist/bin.js push*)", "Bash(env * klyro push*)"],
];

/** Klyro's own MCP addresses, added since that commit to every session's settings, with the default `inbox.port`. */
const DENIED_MCP = `  "deniedMcpServers": [
    {
      "serverUrl": "*://localhost:6767/*"
    },
    {
      "serverUrl": "*://*.ts.net/mcp"
    }
  ],
`;

/** The fixture with DENIED_MCP put in after the key it follows, which every fixture holds once. */
function withDeniedMcp(fixture: string): string {
  const line = '  "promptSuggestionEnabled": false,\n';
  const parts = fixture.split(line);
  expect(parts, "promptSuggestionEnabled in the fixture").toHaveLength(2);
  return parts.join(`${line}${DENIED_MCP}`);
}

/** The status line command, added since that commit to every session's settings but a track author's; the clone is this one. */
const STATUS_LINE = `  "statusLine": {
    "type": "command",
    "command": "\\"\${KLYRO_NODE:-node}\\" '${join(import.meta.dirname, "..", "dist", "bin.js")}' hook status-line"
  },
`;

/** The fixture with STATUS_LINE put in after the key it follows, which every fixture holds once. */
function withStatusLine(fixture: string): string {
  const line = '  "promptSuggestionEnabled": false,\n';
  const parts = fixture.split(line);
  expect(parts, "promptSuggestionEnabled in the fixture").toHaveLength(2);
  return parts.join(`${line}${STATUS_LINE}`);
}

const stateDir = "/klyro-test/state";
const configDir = "/klyro-test/config";
const host = (ok: boolean) => ({ configDir, support: async () => ({ ok, detail: ok ? "ok" : "no sandbox here" }) });
const deps = (raw: unknown, sandbox: ReturnType<typeof host> | undefined) =>
  ({ config: parseConfig(raw), stateDir, home: "/klyro-test/home", ...(sandbox !== undefined ? { sandbox } : {}) }) as unknown as SessionServiceDeps;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const expected = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", "claude-settings", `${name}.json`), "utf8");

/** A deny rule added since that commit: a Linear brief review receipt, after the repo memory's rules, by each name of the state folder. */
const MEMORY_RULES = /(?: {6}"Edit\(\/\/[^"]*\/memory\/\*\*\)",\n)+/;
const withReceipts = (fixture: string): string => fixture.replace(MEMORY_RULES, (rules) => rules + rules.replaceAll("/memory/**", "/cache/linear-reviews/**"));

/**
 * The deny rules of Klyro's own Codex home folder, added since that commit by
 * each name of the state folder: its sign-in after `clerk.json`, read and
 * edited, and an `Edit` rule for the whole folder after the receipts' rules.
 */
const CLERK_RULE = / {6}"(?:Read|Edit)\(\/\/[^"]*\/clerk\.json\)",\n/g;
const RECEIPT_RULES = /(?: {6}"Edit\(\/\/[^"]*\/cache\/linear-reviews\/\*\*\)",\n)+/;
const withCodexHome = (text: string): string =>
  text
    .replace(CLERK_RULE, (rule) => rule + rule.replace("/clerk.json", "/codex-home/auth.json"))
    .replace(RECEIPT_RULES, (rules) => rules + rules.replaceAll("/cache/linear-reviews/**", "/codex-home/**"));

/** The deny rules of the record of misused placeholders, added since that commit after `clerk.json`'s, by each name of the state folder. */
const withMisuse = (text: string): string => text.replace(CLERK_RULE, (rule) => rule + rule.replace("/clerk.json", "/misuse.json"));

/** The deny rules of the log of used secrets, added since that commit after the record of misuses', by each name of the state folder. */
const MISUSE_RULE = / {6}"(?:Read|Edit)\(\/\/[^"]*\/misuse\.json\)",\n/g;
const withSecretAudit = (text: string): string => text.replace(MISUSE_RULE, (rule) => rule + rule.replace("/misuse.json", "/secrets-audit.jsonl"));

/** The deny rules of the folder of drafts, added since that commit after the sign-in store's, by each name of the state folder. */
const IDENTITY_RULES = / {6}"(Read|Edit)\(\/\/[^"]*\/identity\/\*\*\)",\n/g;
const withDrafts = (text: string): string => text.replace(IDENTITY_RULES, (rule) => rule + rule.replace("/identity/**", "/drafts/**"));

/** The deny rules of the triage's pull requests and of the clerk's two records about them, and of the failures on `main`, added since that commit after the accepted overlaps' rules, by each name of the state folder. */
const OVERLAP_RULES = /(?: {6}"Edit\(\/\/[^"]*\/overlaps\.json\)",\n)+/;
const withTriageChanges = (text: string): string => text.replace(OVERLAP_RULES, (rules) => rules + ["changes", "standing", "trouble"].map((name) => rules.replaceAll("/overlaps.json", `/triage-${name}.json`)).join("") + rules.replaceAll("/overlaps.json", "/main-failures.json"));

/** The deny rules of the holds' reasons, added since that commit after the accepted overlaps' rules, by each name of the state folder. */
const withHolds = (text: string): string => text.replace(OVERLAP_RULES, (rules) => rules + rules.replaceAll("/overlaps.json", "/holds.json"));

/** The deny rules of the clerk's signals and of what the lookout found, added since that commit after the runner's waits' rules, by each name of the state folder. */
const WAITS_RULES = /(?: {6}"Edit\(\/\/[^"]*\/runner-waits\.json\)",\n)+/;
const withSignals = (text: string): string => text.replace(WAITS_RULES, (rules) => rules + ["signals", "lookout"].map((name) => rules.replaceAll("/runner-waits.json", `/${name}.json`)).join(""));

/** The deny rule of the weekly usage, added since that commit after the signals' rules, by each name of the state folder. */
const SIGNAL_RULES = /(?: {6}"Edit\(\/\/[^"]*\/signals\.json\)",\n)+/;
const withWeeklyUsage = (text: string): string => text.replace(SIGNAL_RULES, (rules) => rules + rules.replaceAll("/signals.json", "/weekly-usage.json"));

/** The deny rule of the folder with the sessions' proxy tokens, added since that commit before the first rule for edits alone, and the certificate folder's after the receipts' rules, by each name of the state folder. */
const withProxyRules = (text: string): string =>
  text
    .replace('      "Edit(~/.npmrc)",\n', (rule) => `      "Read(~/.claude/session-env/**)",\n${rule}`)
    .replace(RECEIPT_RULES, (rules) => rules + rules.replaceAll("/cache/linear-reviews/**", "/egress-ca/**"));

/** `text` with the entry `added` put in after the entry `after`, which it must hold once. */
function putAfter(text: string, after: string, added: string): string {
  const line = `      "${after}",\n`;
  const parts = text.split(line);
  expect(parts, `"${after}" in the fixture`).toHaveLength(2);
  return parts.join(`${line}      "${added}",\n`);
}

/** `text` without the entry `removed`, which it must hold once. */
function takeOut(text: string, removed: string): string {
  const parts = text.split(`      "${removed}",\n`);
  expect(parts, `"${removed}" in the fixture`).toHaveLength(2);
  return parts.join("");
}

/** The fixture without REMOVED_EXCLUDED, and with DENIED_MCP, STATUS_LINE, the receipt rule, the Codex home folder's, the record of misuses', the log of used secrets', the drafts folder's, the triage's pull requests', the holds', the signals', the lookout's, the weekly usage's and the egress proxy's rules, ADDED_DENY, ADDED_EXCLUDED and ADDED_CREDENTIALS put in, each only where the fixture holds that kind of entry: a worker's deny rules, a sandbox block, any deny rules. */
function withAdded(fixture: string): string {
  let text = withStatusLine(withDeniedMcp(withProxyRules(withWeeklyUsage(withSignals(withHolds(withTriageChanges(withDrafts(withSecretAudit(withMisuse(withCodexHome(withReceipts(fixture))))))))))));
  if (fixture.includes('"Bash(klyro ')) for (const [after, added] of ADDED_DENY) text = putAfter(text, after, added);
  if (fixture.includes('"excludedCommands"')) {
    for (const [after, added] of ADDED_EXCLUDED) text = putAfter(text, after, added);
    for (const removed of REMOVED_EXCLUDED) text = takeOut(text, removed);
  }
  if (!fixture.includes('"deny"')) return text;
  for (const [after, added] of ADDED_CREDENTIALS) {
    for (const tool of ["Read", "Edit"]) {
      text = putAfter(text, `${tool}(${after}/**)`, `${tool}(${added})`);
      text = putAfter(text, `${tool}(${added})`, `${tool}(${added}/**)`);
    }
  }
  return text;
}

/** Fails when the fixture is not the base commit's own, then with the JSON diff when the bytes differ from it with `withAdded`'s changes. */
function matchesBaseCommit(name: string, settings: Record<string, unknown>): void {
  // The fixture is the base commit's own output: its hash is the literal.
  expect(sha256(expected(name)), `${name} fixture`).toBe(BASE_COMMIT_SHA256[name]);
  expect(settingsBytes(settings), name).toBe(withAdded(expected(name)));
}

describe("Claude Code's rendered settings", () => {
  it("are the base commit's for a manager and the triage with the sandbox on: deny rules first, no sandbox block", async () => {
    for (const role of ["manager", "triage"] as const) {
      const settings = await sessionSettingsJson(deps({}, host(true)), "s", role);
      matchesBaseCommit(role, settings);
      expect(Object.keys(settings)[0]).toBe("permissions");
      expect(settings).not.toHaveProperty("sandbox");
    }
  });

  it("are the base commit's for a worker with the sandbox on and supported", async () => {
    const settings = await sessionSettingsJson(deps({}, host(true)), "w", "worker");
    matchesBaseCommit("worker-sandbox", settings);
    expect(settings.sandbox).toMatchObject({ failIfUnavailable: true });
  });

  it("are the base commit's for a guard-only worker where the sandbox cannot run", async () => {
    const settings = await sessionSettingsJson(deps({ sessions: { sandbox: { whenUnavailable: "guard-only" } } }, host(false)), "w", "worker");
    matchesBaseCommit("worker-guard-only", settings);
  });

  it("are the base commit's base-only settings with sessions.sandbox.enabled off, and with no sandbox host", async () => {
    matchesBaseCommit("sandbox-off", await sessionSettingsJson(deps({ sessions: { sandbox: { enabled: false } } }, host(true)), "w", "worker"));
    matchesBaseCommit("sandbox-off", await sessionSettingsJson(deps({}, undefined), "w", "worker"));
  });

  it("are the base commit's for a manager with Remote Control off and auto-compact at 40", async () => {
    const config = { sessions: { manager: { remoteControl: "off", autoCompactPercent: 40 } } };
    matchesBaseCommit("manager-remote-off", await sessionSettingsJson(deps(config, host(true)), "m", "manager"));
  });

  it("are the base commit's for a state folder behind a symlink", () => {
    const policy = buildSecurityPolicy({
      role: "worker",
      stateDir,
      configDir,
      realPaths: { [stateDir]: "/real/state" },
      sandbox: true,
      failIfUnavailable: true,
      allowDomains: [],
      writable: [],
      autoCompactPercent: null,
      remoteControl: "owner",
      ownMcpAddresses: ownMcpAddresses(6767),
    });
    matchesBaseCommit("symlink", renderClaudeSettings(policy));
  });

  it("are the base commit's with hosts and folders the owner added", async () => {
    const config = { sessions: { network: { allow: ["example.com", "*.example.org"] }, sandbox: { writable: ["~/.cache/extra", "/opt/extra"] } } };
    matchesBaseCommit("extras", await sessionSettingsJson(deps(config, host(true)), "w", "worker"));
  });

  it("send the sandbox's network to the port the policy names, and change nothing else", () => {
    const sandbox = { writable: [], allowedHosts: ["example.com"], outsideCommands: [], failIfUnavailable: true };
    const rules = [{ kind: "read", path: "~/.ssh" }] as const;
    const policy = { role: "worker", autoCompactPercent: null, remoteControl: "owner", ownMcpAddresses: [], rules, sandbox } as const;
    const plain = renderClaudeSettings(policy);
    expect(plain).toMatchObject({ permissions: { deny: ["Read(~/.ssh)"] }, sandbox: { network: { allowedDomains: ["example.com"], strictAllowlist: true } } });
    expect(JSON.stringify(plain)).not.toContain("ProxyPort");
    const sent = renderClaudeSettings({ ...policy, sandbox: { ...sandbox, egressPort: 26_123 } }) as typeof plain & { permissions: object; sandbox: object };
    expect(sent).toEqual({
      ...plain,
      sandbox: { ...(plain.sandbox as object), network: { allowedDomains: ["example.com"], strictAllowlist: true, httpProxyPort: 26_123, socksProxyPort: 26_123 } },
    });
  });

  it("refuse a policy with an OS sandbox and no deny rules, rather than drop the sandbox", () => {
    const sandbox = { writable: [], allowedHosts: [], outsideCommands: [], failIfUnavailable: true };
    const policy = { role: "worker", autoCompactPercent: null, remoteControl: "owner", ownMcpAddresses: [], rules: null, sandbox } as const;
    expect(() => renderClaudeSettings(policy)).toThrow(/OS sandbox needs its deny rules/);
    expect(renderClaudeSettings({ ...policy, sandbox: null })).not.toHaveProperty("sandbox");
  });
});

describe("credential paths", () => {
  it("end with each runtime kind's own credential files, Claude Code's first and OpenCode's folders last", () => {
    expect(CREDENTIAL_PATHS.slice(-8)).toEqual([
      "~/.claude/.credentials.json",
      "~/.codex/auth.json",
      "~/.pi/agent/auth.json",
      "~/.local/share/rec/clients/pi/user/auth.json",
      "~/.local/share/opencode",
      "~/.local/state/opencode",
      "~/.config/opencode",
      "~/.local/share/opentunnel",
    ]);
  });

  it("are each ~/ and a path with no * and no trailing /", () => {
    for (const path of CREDENTIAL_PATHS) expect(path, path).toMatch(/^~\/[^*]+[^/]$/);
    // The form check refuses what protectedReadPaths and the renderer would mishandle.
    for (const bad of ["/etc/x", "~/a/", "~/a/**", "~", "~/"]) expect(bad).not.toMatch(/^~\/[^*]+[^/]$/);
  });

  it("are each refused by the guard's credential pattern, as a home path and inside it", () => {
    for (const path of CREDENTIAL_PATHS) {
      const home = `/home/u/${path.slice(2)}`;
      expect(CREDENTIAL_SEGMENT.test(home), home).toBe(true);
      expect(CREDENTIAL_SEGMENT.test(`${home}/inner`), `${home}/inner`).toBe(true);
    }
  });

  it("hold every runtime kind's own credential files", () => {
    const config = parseConfig({ runtimes: MINIMAL_ENTRIES });
    for (const kind of RUNTIME_KINDS) {
      const runtime = resolveRuntime(config, kind);
      expect(runtime.kind).toBe(kind);
      expect(runtime.security.credentialPaths.length, kind).toBeGreaterThan(0);
      for (const path of runtime.security.credentialPaths) expect(CREDENTIAL_PATHS, `${kind}: ${path}`).toContain(path);
    }
  });
});
