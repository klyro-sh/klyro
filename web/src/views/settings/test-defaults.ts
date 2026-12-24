import { act, cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, type Mock, vi } from "vitest";
import type { RoleChoices, RoleView, SettingsView } from "../../../../src/web/shared";
import { type ConfigField, type ConfigView, configCommand, type RemoteView } from "../../../../src/web/shared-admin";
import { App } from "../../App";
import { at, type Call, stubFetch } from "../../test-fetch";
import { removePasskey, stubPasskey } from "../../test-passkey";

/** The defaults GET /api/settings sends with the default config, for the web tests (web/e2e/fixtures.ts keeps its own copy: it has its own tsconfig). */
export const SETTINGS_DEFAULTS: SettingsView["defaults"] = {
  config: {
    maxWorkingSessions: "3",
    timeZone: "UTC",
    awayHours: "null",
    "sessions.manager.model": "null",
    "sessions.manager.effort": "null",
    "sessions.manager.autoCompactPercent": "50",
    "sessions.manager.remoteControl": "owner",
    "sessions.worker.model": "null",
    "sessions.worker.effort": "null",
    "sessions.worker.autoCompactPercent": "null",
    "sessions.worker.remoteControl": "off",
    "sessions.worker.small.model": "null",
    "sessions.worker.small.effort": "null",
    "sessions.triage.model": "null",
    "sessions.triage.effort": "null",
    "sessions.triage.autoCompactPercent": "null",
    "sessions.triage.remoteControl": "off",
  },
  switches: { autoMerge: false, requireSignature: true, scenarioBeforeMerge: false, requireBriefReview: true, paused: false, readyFloor: 2, qualityGate: true, holdNewDependencies: true },
};

/** The read-only helpers, none bound to a runtime, as GET /api/roles sends them. */
export const helperRoles = (): RoleView[] =>
  ["klyro-brief-reviewer", "klyro-code-reviewer", "klyro-premise-checker", "klyro-security-reviewer"].map((name) => ({ name, kind: "agent", model: null, runtime: null, shippedModel: "opus", tools: "Read, Grep, Glob", choices: { ...CHOICES, acceptsOtherModels: false }, shipped: "Reviews.", additions: "" }));

/** A role's choices for the Claude Code runtime, as GET /api/roles sends them. */
export const CHOICES: RoleChoices = { runtime: "claude-code", models: ["haiku", "sonnet", "opus", "fable"], acceptsOtherModels: true, effortLevels: ["low", "medium", "high", "xhigh", "max"], autoCompact: true, remoteControl: true };

/** GET /api/settings with the default config, no track and no change logged. */
export const SETTINGS_VIEW: SettingsView = {
  settings: {
    maxWorkingSessions: 3,
    timeZone: "UTC",
    awayHours: null,
    manager: { runtime: null, model: null, effort: null, autoCompactPercent: 50, remoteControl: "owner", choices: CHOICES },
    worker: { runtime: null, model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices: CHOICES, small: { model: null, effort: null } },
    triage: { runtime: null, model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices: CHOICES },
    runtimes: { ids: ["claude-code"], sessionIds: ["claude-code"], helperIds: ["claude-code"], default: "claude-code", blindPick: null },
  },
  tracks: [],
  log: [],
  defaults: SETTINGS_DEFAULTS,
};

const signed = (key: string, type: ConfigField["type"], value: string, more: Partial<ConfigField> = {}): ConfigField => ({ key, group: key.split(".")[0] ?? key, type, nullable: false, value, default: value, set: false, signed: true, ...more });

/** The Safety section's keys at their defaults, as GET /api/admin/config sends them. */
export const SAFETY_FIELDS: readonly ConfigField[] = [
  signed("sensitivePaths", "list", "[]", { group: "general" }),
  signed("gates.autoMerge", "boolean", "false"),
  signed("gates.holdNewDependencies", "boolean", "true"),
  signed("gates.requireSignature", "boolean", "true"),
  signed("gates.acceptResults", "enum", '"ask"', { choices: ["ask", "auto"] }),
  signed("gates.messagePeople", "enum", '"ask"', { choices: ["ask", "decide"] }),
  signed("gates.breakingChanges", "enum", '"ask"', { choices: ["ask", "decide"] }),
  signed("gates.folderTrust", "list", "[]"),
  signed("gates.sensitiveExcept", "list", "[]"),
  signed("sessions.sandbox.enabled", "boolean", "true"),
  signed("sessions.sandbox.whenUnavailable", "enum", '"refuse"', { choices: ["refuse", "guard-only"] }),
  signed("sessions.sandbox.writable", "list", "[]"),
  signed("sessions.network.allow", "list", "[]"),
  signed("runtimes.claude-code.command", "string", '"claude"'),
  signed("runtimes.claude-code.permissionMode", "enum", "null", { nullable: true, choices: ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"] }),
  signed("runtimes.claude-code.plugin", "boolean", "true"),
  signed("qualityGate.requiredScanners", "list", '["gitleaks"]', { choices: ["gitleaks", "osv-scanner", "semgrep"] }),
  signed("qualityGate.semgrepConfig", "string", '"p/default"'),
  signed("github.acceptedBypass", "list", "[]"),
  signed("github.checksApp.id", "integer", "null", { nullable: true, max: Number.MAX_SAFE_INTEGER }),
];

/** The raw record of the other runtimes, whose key has no row. */
const RUNTIMES = signed("runtimes", "object", "{}", { group: "general" });

const unsigned = (key: string, type: ConfigField["type"], value: string, more: Partial<ConfigField> = {}): ConfigField => signed(key, type, value, { signed: false, ...more });

const DISPOSABLE = JSON.stringify([
  "node_modules", "dist", "build", "out", ".next", ".nuxt", "target", ".venv", "venv", "__pycache__", "coverage", ".turbo",
  ".cache", ".parcel-cache", ".pytest_cache", ".mypy_cache", ".gradle", ".DS_Store", ".eslintcache", ".zuke", ".dart_tool", "*.log", "*.tsbuildinfo", "*.pyc",
]);

/** The Housekeeping section's keys at their defaults, as GET /api/admin/config sends them. */
export const HOUSEKEEPING_FIELDS: readonly ConfigField[] = [
  unsigned("janitor.enabled", "boolean", "true"),
  unsigned("janitor.intervalMinutes", "integer", "60", { min: 10, max: 1440 }),
  unsigned("janitor.docker", "boolean", "true"),
  signed("janitor.disposableIgnored", "list", DISPOSABLE),
  unsigned("janitor.reportKeptAfterDays", "integer", "7", { min: 1, max: 365 }),
  unsigned("janitor.warnGb", "number", "20", { min: 1, max: 10000 }),
  unsigned("memoryDigest.enabled", "boolean", "true"),
  unsigned("memoryDigest.at", "string", '"09:00"'),
  unsigned("memoryDigest.minActivity", "integer", "3", { min: 1, max: 1000 }),
  unsigned("snapshots.dir", "string", "null", { nullable: true }),
  unsigned("snapshots.keepDays", "integer", "14", { min: 1, max: 365 }),
  signed("updates.auto", "boolean", "false"),
  unsigned("updates.intervalMinutes", "integer", "30", { min: 10, max: 1440 }),
  unsigned("watchdog.autoFix", "boolean", "true"),
  unsigned("watchdog.thresholdMinutes", "integer", "15", { min: 5, max: 240 }),
  unsigned("watchdog.capPerHour", "integer", "1", { min: 1, max: 6 }),
  unsigned("watchdog.stopAfter", "integer", "2", { min: 1, max: 10 }),
  unsigned("github.budgetGuardPercent", "integer", "20", { min: 0, max: 50 }),
  unsigned("github.searchSpacingMs", "integer", "2000", { min: 0, max: 60000 }),
];

/** The Feedback section's keys at their defaults. */
export const FEEDBACK_FIELDS: readonly ConfigField[] = [
  unsigned("selfImprovement.enabled", "boolean", "true"),
  unsigned("selfImprovement.triageStopAfter", "integer", "3", { min: 0, max: 30 }),
  signed("selfImprovement.fixes", "enum", '"issues"', { choices: ["issues", "prs"] }),
  signed("selfImprovement.repo", "string", '"klyro-sh/klyro"'),
  signed("selfImprovement.track", "string", "null", { nullable: true }),
];

/** The rows of Access at their defaults. */
export const ACCESS_FIELDS: readonly ConfigField[] = [
  signed("remote.enabled", "boolean", "false"),
  signed("remote.login", "string", "null", { nullable: true }),
  signed("remote.port", "integer", "6780", { min: 1024, max: 65535 }),
  signed("remote.httpsPort", "integer", "8443", { min: 1, max: 65535 }),
  unsigned("remote.full", "boolean", "false"),
  unsigned("inbox.port", "integer", "6767", { min: 1024, max: 65535 }),
  signed("identity.signIn", "boolean", "true"),
];

/** The rows of General's Runner and Providers groups at their defaults. */
export const GENERAL_FIELDS: readonly ConfigField[] = [
  unsigned("runner.intervalMinutes", "integer", "15", { min: 5, max: 60 }),
  signed("providers.tracker", "enum", '"github"', { choices: ["github", "linear"] }),
  signed("providers.linear", "object", "null", { nullable: true }),
  signed("providers.codeHost", "enum", '"github"', { choices: ["github"] }),
  signed("providers.repoCodeHosts", "object", "{}"),
];

/** A key whose row reads the page's own settings, not the config view. */
const WORKERS = unsigned("maxWorkingSessions", "integer", "3", { group: "general", min: 1, max: 20 });

/** The blind pick's model, a row of Sessions & roles built on the config view; it needs no passkey to exist. */
export const BLIND_PICK_MODEL: ConfigField = unsigned("inbox.blindPickModel", "string", "null", { nullable: true });

/** A value given as JSON; one that is not JSON as text. */
function valueOf(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return json;
  }
}

/** The text of a config file that holds these values, given as JSON by dotted key. */
function fileOf(values: Readonly<Record<string, string>>): string {
  const file: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    const path = key.split(".");
    let node = file;
    for (const name of path.slice(0, -1)) node = (node[name] ??= {}) as Record<string, unknown>;
    node[path.at(-1) ?? key] = valueOf(value);
  }
  return JSON.stringify(file, null, 2);
}

/** A config answer with the key of every row built on the config view and two keys more; `values` holds the saved values that are not the default, as JSON. */
export function configView(values: Readonly<Record<string, string>> = {}, passkey = true): ConfigView {
  const fields = [RUNTIMES, ...SAFETY_FIELDS, ...HOUSEKEEPING_FIELDS, ...FEEDBACK_FIELDS, ...ACCESS_FIELDS, ...GENERAL_FIELDS, WORKERS].map((f) => {
    const value = values[f.key];
    return value === undefined ? f : { ...f, value, set: true };
  });
  return { configFile: "/c", stateDir: "/s", passkey, fields, file: fileOf(values) };
}

const remoteView = (registered: boolean): RemoteView => ({
  enabled: false,
  login: null,
  localUrl: "http://localhost:6767/inbox",
  httpsPort: 8443,
  keys: [],
  passkey: { registered },
  full: false,
});

/** A value of POST /admin/config as the config view then holds it. */
const stored = (text: string): string => JSON.stringify(valueOf(text));

/** The row of a setting. */
export function rowOf(key: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`[data-setting="${key}"]`);
  if (row === null) throw new Error(`no row for ${key}`);
  return row;
}
export const click = (element: HTMLElement) => act(async () => void fireEvent.click(element));

interface ConfigServer {
  /** Every request the page made. */
  calls: Call[];
  routes: Record<string, unknown>;
  /** What the owner answers to a question. */
  agree: boolean;
  confirm: Mock<() => boolean>;
  /** Opens the page on a server that stores each value it is sent and answers the whole config. */
  open: (path: string, setup?: { readonly values?: Readonly<Record<string, string>>; readonly passkey?: boolean; readonly view?: ConfigView }) => Promise<void>;
}

/** Sets up a fake config server, passkey and `confirm` for each test of the file that calls it. */
export function useConfigServer(): ConfigServer {
  configure({ asyncUtilTimeout: 3_000 });
  const server: ConfigServer = {
    calls: [],
    routes: {},
    agree: true,
    confirm: vi.fn(() => true),
    open: async (path, { values = {}, passkey = true, view } = {}) => {
      const saved: Record<string, string> = { ...values };
      server.routes = {
        "GET /api/identity": { signIn: false, passkey: true, signedIn: false, recovery: "" },
        "GET /api/settings": SETTINGS_VIEW,
        "GET /api/admin/remote": remoteView(passkey),
        "GET /api/admin/config": view ?? configView(values, passkey),
        "POST /api/admin/sign": { challenge: "abc" },
        "POST /api/admin/config": ({ key, value }: { key: string; value: string }) => {
          saved[key] = stored(value);
          return { command: configCommand(key, value), config: configView(saved, passkey) };
        },
      };
      at(path);
      render(createElement(App));
      await waitFor(() => rowOf("runner.intervalMinutes"));
      expect(await screen.findByText("http://localhost:6767/inbox")).toBeTruthy();
    },
  };
  beforeEach(() => {
    server.calls = [];
    server.agree = true;
    server.confirm = vi.fn(() => server.agree);
    stubFetch(
      () => server.routes,
      () => server.calls,
    );
    vi.stubGlobal("confirm", server.confirm);
    stubPasskey();
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true, writable: true });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    removePasskey();
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  });
  return server;
}
