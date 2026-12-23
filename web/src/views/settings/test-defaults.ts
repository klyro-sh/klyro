import type { RoleChoices, SettingsView } from "../../../../src/web/shared";
import type { ConfigField, ConfigView } from "../../../../src/web/shared-admin";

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
    runtimes: { ids: ["claude-code"], default: "claude-code", blindPick: null },
  },
  tracks: [],
  log: [],
  defaults: SETTINGS_DEFAULTS,
};

const signed = (key: string, type: ConfigField["type"], value: string, more: Partial<ConfigField> = {}): ConfigField => ({ key, group: key.split(".")[0] ?? key, type, nullable: false, value, default: value, set: false, signed: true, ...more });

/** The Safety section's keys at their defaults, as GET /api/admin/config sends them. */
export const SAFETY_FIELDS: readonly ConfigField[] = [
  signed("sensitivePaths", "list", "[]", { group: "general" }),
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

/** The raw record All settings keeps for a second runtime. */
const RUNTIMES = signed("runtimes", "object", "{}", { group: "general" });

const JANITOR: ConfigField = { key: "janitor.intervalMinutes", group: "janitor", type: "integer", nullable: false, min: 10, max: 1440, value: "60", default: "60", set: false, signed: false };

/** A config answer with the Safety keys and two keys of All settings; `values` holds the saved values that are not the default, as JSON. */
export function configView(values: Readonly<Record<string, string>> = {}, passkey = true): ConfigView {
  const fields = [RUNTIMES, ...SAFETY_FIELDS, JANITOR].map((f) => {
    const value = values[f.key];
    return value === undefined ? f : { ...f, value, set: true };
  });
  return { configFile: "/c", stateDir: "/s", passkey, fields };
}
