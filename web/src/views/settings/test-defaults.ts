import type { RoleChoices, SettingsView } from "../../../../src/web/shared";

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
