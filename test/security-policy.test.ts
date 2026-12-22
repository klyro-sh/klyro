import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { CREDENTIAL_SEGMENT } from "../src/plugin/hooks.js";
import { renderClaudeSettings } from "../src/runtimes/claude-code/settings.js";
import { RUNTIME_KINDS } from "../src/runtimes/types.js";
import { RUNTIMES } from "../src/runtimes/index.js";
import { CREDENTIAL_PATHS } from "../src/sessions/protected-paths.js";
import { buildSecurityPolicy } from "../src/sessions/sandbox.js";
import { type SessionServiceDeps, sessionSettingsJson, settingsBytes } from "../src/sessions/service.js";

/**
 * Claude Code's settings for every role and option, byte for byte. The
 * hashes, and the JSON in test/fixtures/claude-settings/, were produced by
 * the builders at commit 2625d09 (`buildSessionSettings` and
 * `buildBaseSettings` in src/sessions/sandbox.ts, before klyro-sh/klyro#260
 * split them into a policy and a renderer), never by this code.
 * klyro-sh/klyro#160 then added its three `klyro change` entries to
 * `worker-sandbox`, `symlink` and `extras` by hand.
 */
const BASE_COMMIT_SHA256: Readonly<Record<string, string>> = {
  manager: "18786237e15f2bb6ae34892dbf7d2e6a34cefb7ba68d0b5242b428f273e3be6d",
  triage: "d60832955e3fd50c30ccd3f153b0c27fb570748960468e7752b00473a6ff729b",
  "worker-sandbox": "b780af79519776928ce2612476c2e4df0357618494c9d6400cacee4eb7d39605",
  "worker-guard-only": "03e9889f498deab75780a0f45f1557c8af45d4344f379b8cc8ed30b7217e7047",
  "sandbox-off": "2312bab4dd62e770195d26c9eed2d0a161f70b3de2af484cd4be585ef0dd63c8",
  "manager-remote-off": "8a225ce76e72fadf3240fbc2beb984ed109baeea31d3b395594263ce1c1cd303",
  symlink: "556ee194d0df72d5bb522c441f3448614a43b7c38f6aeb8a25349074197127ba",
  extras: "6da0ef622f3a919ce601c18dea7d2afb48f192432b2f7d013bd9d7adbafa09e2",
};

const stateDir = "/klyro-test/state";
const configDir = "/klyro-test/config";
const host = (ok: boolean) => ({ configDir, support: async () => ({ ok, detail: ok ? "ok" : "no sandbox here" }) });
const deps = (raw: unknown, sandbox: ReturnType<typeof host> | undefined) =>
  ({ config: parseConfig(raw), stateDir, ...(sandbox !== undefined ? { sandbox } : {}) }) as unknown as SessionServiceDeps;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const expected = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", "claude-settings", `${name}.json`), "utf8");

/** Fails with the JSON diff when the bytes differ, then on the hash. */
function matchesBaseCommit(name: string, settings: Record<string, unknown>): void {
  const bytes = settingsBytes(settings);
  const want = BASE_COMMIT_SHA256[name];
  // The fixture is the base commit's own output, plus klyro-sh/klyro#160's three entries by hand: its hash is the literal.
  expect(sha256(expected(name)), `${name} fixture`).toBe(want);
  expect(bytes, name).toBe(expected(name));
  expect(sha256(bytes), name).toBe(want);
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
    });
    matchesBaseCommit("symlink", renderClaudeSettings(policy));
  });

  it("are the base commit's with hosts and folders the owner added", async () => {
    const config = { sessions: { network: { allow: ["example.com", "*.example.org"] }, sandbox: { writable: ["~/.cache/extra", "/opt/extra"] } } };
    matchesBaseCommit("extras", await sessionSettingsJson(deps(config, host(true)), "w", "worker"));
  });

  it("refuse a policy with an OS sandbox and no deny rules, rather than drop the sandbox", () => {
    const sandbox = { writable: [], allowedHosts: [], outsideCommands: [], failIfUnavailable: true };
    const policy = { role: "worker", autoCompactPercent: null, remoteControl: "owner", rules: null, sandbox } as const;
    expect(() => renderClaudeSettings(policy)).toThrow(/OS sandbox needs its deny rules/);
    expect(renderClaudeSettings({ ...policy, sandbox: null })).not.toHaveProperty("sandbox");
  });
});

describe("credential paths", () => {
  it("end with Claude Code's own credential file, as before", () => {
    expect(CREDENTIAL_PATHS.at(-1)).toBe("~/.claude/.credentials.json");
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
    for (const kind of RUNTIME_KINDS) {
      const runtime = RUNTIMES[kind](kind, { command: "x", permissionMode: null, plugin: true });
      expect(runtime.security.credentialPaths.length, kind).toBeGreaterThan(0);
      for (const path of runtime.security.credentialPaths) expect(CREDENTIAL_PATHS, `${kind}: ${path}`).toContain(path);
    }
  });
});
